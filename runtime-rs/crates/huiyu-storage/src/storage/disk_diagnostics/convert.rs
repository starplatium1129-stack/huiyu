use super::*;
use crate::storage::{Context, Work, gallery_index, json, stringify};
use image::{
    DynamicImage, ImageDecoder, ImageEncoder,
    codecs::{png::PngDecoder, webp::WebPEncoder},
};
use rusqlite::{OptionalExtension, params};
use std::io::{Cursor, Write};
use tokio::sync::{OwnedSemaphorePermit, oneshot};

const MAX_BYTES: u64 = 24 << 20;
const MAX_PIXELS: u64 = 16 << 20;
const MAX_BATCH: usize = 8;

#[derive(Clone)]
pub struct Conversion {
    pub public: Candidate,
    pub output_bytes: u64,
    relative: PathBuf,
    hash: String,
    identity: file_identity::FileId,
    version: file_identity::Version,
    revision: i64,
    artwork: String,
    days: u64,
    encoded_webp: Option<std::sync::Arc<Vec<u8>>>,
}

struct PreparedItem {
    input: Conversion,
    output: tempfile::NamedTempFile,
    webp_hash: String,
}

type CommitOutcome = Vec<(String, Option<u64>)>;

pub(in crate::storage) struct Prepared {
    items: Vec<PreparedItem>,
    _permit: OwnedSemaphorePermit,
    pub reply: oneshot::Sender<Result<CommitOutcome>>,
}

struct Artwork {
    key: String,
    revision: i64,
    alias: String,
    body: serde_json::Value,
}

fn valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 128
        && alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn eligible_without_operations(db: &Connection, hash: &str) -> Result<Option<Artwork>> {
    let record: Option<(String, i64, String, String)> = db
        .prepare_cached(
            "SELECT a.id_key,a.revision,al.alias,a.body FROM media_objects m
         JOIN media_refs r ON r.hash=m.hash AND r.owner_kind='artwork'
         JOIN artworks a ON a.id_key=r.owner_id AND a.deleted_at IS NULL
         JOIN media_aliases al ON al.hash=m.hash
         WHERE m.hash=?1 AND m.mime='image/png'
         AND (SELECT COUNT(*) FROM media_refs WHERE hash=?1)=1
         AND (SELECT COUNT(*) FROM media_aliases WHERE hash=?1)=1
         AND NOT EXISTS(SELECT 1 FROM leases WHERE hash=?1)
         AND NOT EXISTS(SELECT 1 FROM studio_versions WHERE media_alias=al.alias)",
        )?
        .query_row([hash], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()?;
    let Some((key, revision, alias, raw)) = record else {
        return Ok(None);
    };
    let body: serde_json::Value = serde_json::from_str(&raw)?;
    if body["image_id"] != alias
        || gallery_index::facets(&body)["favorite"] != false
        || !valid_alias(&alias)
    {
        return Ok(None);
    }
    Ok(Some(Artwork {
        key,
        revision,
        alias,
        body,
    }))
}

// A task or save receipt owns the exact source bytes. Never rebind those
// aliases. Check every candidate's hash and quoted alias in one table scan.
fn bound_in_operations(db: &Connection, targets: &[(&str, &str)]) -> Result<Vec<bool>> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let mut needles = Vec::with_capacity(targets.len() * 2);
    for &(hash, alias) in targets {
        needles.push(hash.to_owned());
        needles.push(format!("\"{alias}\""));
    }
    let ac = aho_corasick::AhoCorasick::new(&needles)
        .map_err(|_| ApiError::invalid("操作表模式构建失败"))?;
    let mut bound = vec![false; targets.len()];
    let mut remaining = targets.len();
    let mut stmt = db.prepare_cached(
        "SELECT input_json, receipt_json FROM operations
         WHERE input_json != 'null' OR receipt_json IS NOT NULL",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        for col in [0usize, 1usize] {
            if let rusqlite::types::ValueRef::Text(bytes) = row.get_ref(col)? {
                let text = std::str::from_utf8(bytes)
                    .map_err(|error| rusqlite::Error::Utf8Error(col, error))?;
                for mat in ac.find_overlapping_iter(text) {
                    let index = mat.pattern().as_usize() / 2;
                    if !bound[index] {
                        bound[index] = true;
                        remaining -= 1;
                        if remaining == 0 {
                            return Ok(bound);
                        }
                    }
                }
            }
        }
    }
    Ok(bound)
}

fn plain_png(bytes: &[u8]) -> bool {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return false;
    }
    let mut offset = 8;
    let (mut header, mut image) = (false, false);
    while let Some(prefix) = bytes.get(offset..offset + 8) {
        let len = u32::from_be_bytes(prefix[..4].try_into().unwrap()) as usize;
        let Some(next) = offset
            .checked_add(12)
            .and_then(|start| start.checked_add(len))
            .filter(|end| *end <= bytes.len())
        else {
            return false;
        };
        match &prefix[4..] {
            b"IHDR" if !header && !image && len == 13 => header = true,
            b"IDAT" if header => image = true,
            b"IEND" if image && len == 0 && next == bytes.len() => return true,
            // Never drop private chunks, ICC, text, palette or animation.
            _ => return false,
        }
        offset = next;
    }
    false
}

fn webp(bytes: &[u8]) -> Result<Option<Vec<u8>>> {
    if !plain_png(bytes) {
        return Ok(None);
    }
    let issue = |_| ApiError::invalid("PNG 无法无损转换");
    let decoder = PngDecoder::new(Cursor::new(bytes)).map_err(issue)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_PIXELS
        || !matches!(
            decoder.color_type(),
            image::ColorType::Rgb8 | image::ColorType::Rgba8
        )
    {
        return Ok(None);
    }
    let pixels = DynamicImage::from_decoder(decoder)
        .map_err(issue)?
        .into_rgba8();
    let mut output = Vec::new();
    WebPEncoder::new_lossless(&mut output)
        .write_image(&pixels, width, height, image::ExtendedColorType::Rgba8)
        .map_err(issue)?;
    if output.len() >= bytes.len() {
        return Ok(None);
    }
    let decoded = image::load_from_memory_with_format(&output, image::ImageFormat::WebP)
        .map_err(issue)?
        .into_rgba8();
    if decoded != pixels {
        return Err(ApiError::invalid("WebP 像素校验不一致"));
    }
    Ok(Some(output))
}

fn read_original(root: &Path, relative: &Path, expected: u64, hash: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(managed_path(root, relative)?)?
        .take(expected + 1)
        .read_to_end(&mut bytes)?;
    if expected != bytes.len() as u64 || hex::encode(Sha256::digest(&bytes)) != hash {
        return Err(ApiError::invalid("原图内容已变化"));
    }
    Ok(bytes)
}

fn scan(root: &Path, days: u64) -> Result<(Vec<Conversion>, bool)> {
    if !(7..=3650).contains(&days) {
        return Err(ApiError::invalid("作品年龄须为 7–3650 天"));
    }
    let connection = db(root)?;
    let mut stmt = connection.prepare_cached(
        "SELECT m.hash, m.bytes, a.id_key, a.revision, al.alias, a.body
         FROM media_objects m
         JOIN media_refs r ON r.hash=m.hash AND r.owner_kind='artwork'
         JOIN artworks a ON a.id_key=r.owner_id AND a.deleted_at IS NULL
         JOIN media_aliases al ON al.hash=m.hash
         WHERE m.mime='image/png' AND m.bytes <= ?1
           AND (SELECT COUNT(*) FROM media_refs WHERE hash=m.hash)=1
           AND (SELECT COUNT(*) FROM media_aliases WHERE hash=m.hash)=1
           AND NOT EXISTS(SELECT 1 FROM leases WHERE hash=m.hash)
           AND NOT EXISTS(SELECT 1 FROM studio_versions WHERE media_alias=al.alias)",
    )?;
    struct PreCandidate {
        relative: PathBuf,
        hash: String,
        alias: String,
        bytes: u64,
        identity: file_identity::FileId,
        version: file_identity::Version,
        revision: i64,
        artwork: String,
    }
    let rows = stmt.query_map([MAX_BYTES as i64], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
        ))
    })?;
    let mut pre = Vec::new();
    let mut partial = false;
    for row in rows {
        let (hash, bytes_i64, key, revision, alias, raw) = row?;
        if bytes_i64 <= 0 || !media::valid_hash(&hash) || !valid_alias(&alias) {
            continue;
        }
        let Ok(body) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if body["image_id"] != alias || gallery_index::facets(&body)["favorite"] != false {
            continue;
        }
        let bytes = bytes_i64 as u64;
        let relative = PathBuf::from(format!("media/objects/{}/{}", &hash[..2], hash));
        let Ok((meta, identity, version)) = inspect(root, &relative) else {
            continue;
        };
        if identity.links != 1 || meta.len() != bytes || !old_enough(&meta, days) {
            continue;
        }
        if pre.len() >= 32 {
            partial = true;
            break;
        }
        pre.push(PreCandidate {
            relative,
            hash,
            alias,
            bytes,
            identity,
            version,
            revision,
            artwork: key,
        });
    }
    if !pre.is_empty() {
        let targets: Vec<(&str, &str)> = pre
            .iter()
            .map(|item| (item.hash.as_str(), item.alias.as_str()))
            .collect();
        let bound = bound_in_operations(&connection, &targets)?;
        pre = pre
            .into_iter()
            .zip(bound)
            .filter_map(|(item, is_bound)| (!is_bound).then_some(item))
            .collect();
    }
    let encoded: Vec<Option<Conversion>> = pre
        .into_par_iter()
        .map(|item| {
            let data = read_original(root, &item.relative, item.bytes, &item.hash).ok()?;
            let encoded = webp(&data).ok()??;
            let output_bytes = encoded.len() as u64;
            Some(Conversion {
                public: Candidate {
                    id: uuid::Uuid::new_v4().to_string(),
                    path: item.relative.to_string_lossy().into(),
                    bytes: item.bytes,
                    reason: "convertPng",
                },
                output_bytes,
                hash: item.hash,
                relative: item.relative,
                identity: item.identity,
                version: item.version,
                revision: item.revision,
                artwork: item.artwork,
                days,
                encoded_webp: Some(std::sync::Arc::new(encoded)),
            })
        })
        .collect();
    let mut candidates = Vec::new();
    for item in encoded.into_iter().flatten() {
        if candidates.len() >= MAX_BATCH {
            partial = true;
            break;
        }
        candidates.push(item);
    }
    Ok((candidates, partial))
}

fn pinned(root: &Path, row: &Conversion) -> Result<bool> {
    let (meta, identity, version) = inspect(root, &row.relative)?;
    Ok(row.identity == identity
        && row.version == version
        && meta.len() == row.public.bytes
        && old_enough(&meta, row.days))
}

impl Prepared {
    pub(in crate::storage) fn commit(self, c: &mut Context) {
        let Self {
            items,
            _permit,
            reply,
        } = self;
        let mut items: Vec<Option<PreparedItem>> = items.into_iter().map(Some).collect();
        let metadata: Vec<(String, Conversion)> = items
            .iter()
            .map(|slot| {
                let item = slot.as_ref().unwrap();
                (item.input.public.id.clone(), item.input.clone())
            })
            .collect();
        // Use the same owner, epoch and FULL commit barrier as the save path.
        // New bytes reach their object path first; failed commits cannot delete
        // the original. Normal object GC later reclaims any unpublished object.
        let result = c.durable(|c| {
            c.transaction(|c| {
                let mut surviving = Vec::new();
                let mut seen_webp_hashes = HashSet::new();
                for (index, slot) in items.iter().enumerate() {
                    let item = slot.as_ref().unwrap();
                    if !pinned(&c.root, &item.input)? {
                        continue;
                    }
                    let Some(art) = eligible_without_operations(&c.db, &item.input.hash)? else {
                        continue;
                    };
                    if art.key != item.input.artwork || art.revision != item.input.revision {
                        continue;
                    }
                    let target = media::object_path(&c.root, &item.webp_hash)?;
                    if target.exists() || !seen_webp_hashes.insert(item.webp_hash.clone()) {
                        continue;
                    }
                    surviving.push((index, art));
                }
                let mut committed = vec![false; items.len()];
                if surviving.is_empty() {
                    return Ok(committed);
                }
                let targets: Vec<(&str, &str)> = surviving
                    .iter()
                    .map(|(index, art)| {
                        let item = items[*index].as_ref().unwrap();
                        (item.input.hash.as_str(), art.alias.as_str())
                    })
                    .collect();
                let bound = bound_in_operations(&c.db, &targets)?;
                let mut sync_parents = HashSet::new();
                for ((index, mut art), is_bound) in surviving.into_iter().zip(bound) {
                    if is_bound {
                        continue;
                    }
                    let item = items[index].take().unwrap();
                    let target = media::object_path(&c.root, &item.webp_hash)?;
                    if target.exists() {
                        continue;
                    }
                    let parent = target.parent().expect("object parent").to_path_buf();
                    fs::create_dir_all(&parent)?;
                    let target = media::object_path(&c.root, &item.webp_hash)?;
                    let _file = item.output.persist_noclobber(&target).map_err(|e| e.error)?;
                    sync_parents.insert(parent);
                    let alias = format!("webp-{}", uuid::Uuid::new_v4());
                    c.db.execute(
                        "INSERT INTO media_objects VALUES(?1,?2,'image/webp')",
                        params![item.webp_hash, item.input.output_bytes as i64],
                    )?;
                    c.db.execute(
                        "INSERT INTO media_aliases VALUES(?1,?2)",
                        params![alias, item.webp_hash],
                    )?;
                    c.db.execute(
                        "UPDATE media_refs SET hash=?1 WHERE owner_kind='artwork' AND owner_id=?2 AND hash=?3",
                        params![item.webp_hash, art.key, item.input.hash],
                    )?;
                    art.body["image_id"] = json!(alias);
                    let revision = c.next_revision()?;
                    c.db.execute(
                        "UPDATE artworks SET body=?1,revision=?2 WHERE id_key=?3",
                        params![stringify(&art.body), revision, art.key],
                    )?;
                    c.db.execute(
                        "DELETE FROM media_aliases WHERE alias=?1 AND hash=?2",
                        params![art.alias, item.input.hash],
                    )?;
                    c.db.execute("DELETE FROM media_objects WHERE hash=?1", [&item.input.hash])?;
                    committed[index] = true;
                }
                for parent in sync_parents {
                    schema::sync_dir(&parent)?;
                }
                Ok(committed)
            })
        });
        let result = result.map(|committed| {
            metadata
                .into_iter()
                .zip(committed)
                .map(|((id, input), is_committed)| {
                    let freed = is_committed.then(|| {
                        if pinned(&c.root, &input).unwrap_or(false)
                            && managed_path(&c.root, &input.relative)
                                .ok()
                                .is_some_and(|path| fs::remove_file(path).is_ok())
                        {
                            input.public.bytes.saturating_sub(input.output_bytes)
                        } else {
                            0
                        }
                    });
                    (id, freed)
                })
                .collect()
        });
        let _ = reply.send(result);
    }
}

impl Storage {
    pub async fn disk_convert_preview(&self, days: u64) -> Result<(Vec<Conversion>, bool)> {
        let root = self.root.clone();
        blocking(move || scan(&root, days)).await
    }
    pub async fn disk_convert_apply(
        &self,
        rows: Vec<Conversion>,
        ids: Vec<String>,
    ) -> Result<DiskCleanupReceipt> {
        let choices: HashSet<_> = ids.iter().map(String::as_str).collect();
        if choices.is_empty()
            || choices.len() > MAX_BATCH
            || choices.len() != ids.len()
            || !choices
                .iter()
                .all(|id| rows.iter().any(|r| r.public.id == *id))
        {
            return Err(ApiError::invalid("转码选择与预览不一致"));
        }
        let selected: Vec<Conversion> = rows
            .into_iter()
            .filter(|r| choices.contains(r.public.id.as_str()))
            .collect();
        let permit = self.result_writes.acquire(false).await?;
        let root = self.root.clone();
        let (prepared_items, skipped) = blocking(move || -> Result<(Vec<PreparedItem>, Vec<String>)> {
            let mut prepared_items = Vec::new();
            let mut skipped = Vec::new();
            for row in selected {
                let id = row.public.id.clone();
                let staged = (|| -> Result<Option<PreparedItem>> {
                    if !pinned(&root, &row)? {
                        return Ok(None);
                    }
                    let encoded = if let Some(cached) = row
                        .encoded_webp
                        .as_ref()
                        .filter(|buf| buf.len() as u64 == row.output_bytes)
                    {
                        cached.clone()
                    } else {
                        let input =
                            read_original(&root, &row.relative, row.public.bytes, &row.hash)?;
                        let Some(fresh) = webp(&input)? else {
                            return Ok(None);
                        };
                        if fresh.len() as u64 != row.output_bytes {
                            return Ok(None);
                        }
                        std::sync::Arc::new(fresh)
                    };
                    let webp_hash = hex::encode(Sha256::digest(encoded.as_slice()));
                    let directory = managed_path(&root, Path::new("media/staging"))?;
                    fs::create_dir_all(&directory)?;
                    let mut output = tempfile::Builder::new()
                        .prefix("diagnostic-webp-")
                        .tempfile_in(directory)?;
                    output.write_all(&encoded)?;
                    output.as_file().sync_all()?;
                    Ok(Some(PreparedItem {
                        input: row,
                        output,
                        webp_hash,
                    }))
                })();
                match staged {
                    Ok(Some(item)) => prepared_items.push(item),
                    _ => skipped.push(id),
                }
            }
            Ok((prepared_items, skipped))
        })
        .await?;
        let mut receipt = DiskCleanupReceipt {
            skipped,
            ..DiskCleanupReceipt::default()
        };
        if !prepared_items.is_empty() {
            let (reply, outcome) = oneshot::channel();
            self.sender
                .send(Work::DiskConversion(Prepared {
                    items: prepared_items,
                    _permit: permit,
                    reply,
                }))
                .await
                .map_err(|_| crate::storage::unavailable())?;
            for (id, freed) in outcome
                .await
                .map_err(|_| crate::storage::commit_unknown())??
            {
                match freed {
                    Some(freed) => {
                        receipt.converted.push(id);
                        receipt.freed_bytes += freed;
                    }
                    None => receipt.skipped.push(id),
                }
            }
        }
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn conversion_preserves_recipe_and_pixels_and_refuses_late_favorite() {
        let area = tempfile::tempdir().unwrap();
        let storage = Storage::open(area.path().to_owned(), "convert-fixture".into(), true)
            .await
            .unwrap();
        let db = Connection::open(area.path().join("huiyu.sqlite3")).unwrap();
        let fixture = |id: &str, seed: u8| {
            let pixels = image::RgbImage::from_fn(320, 512, |x, y| {
                image::Rgb([(x / 40) as u8, (y / 32) as u8, seed])
            });
            let mut png = Cursor::new(Vec::new());
            DynamicImage::ImageRgb8(pixels.clone())
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            let bytes = png.into_inner();
            let hash = hex::encode(Sha256::digest(&bytes));
            let path = media::object_path(area.path(), &hash).unwrap();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &bytes).unwrap();
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_times(
                    fs::FileTimes::new()
                        .set_modified(SystemTime::now() - Duration::from_secs(100 * 86400)),
                )
                .unwrap();
            let body = json!({"id":id,"image_id":id,"favorite":false,"prompt":"keep exact recipe","seed":994,"timestamp":1});
            db.execute(
                "INSERT INTO media_objects VALUES(?1,?2,'image/png')",
                params![hash, bytes.len() as i64],
            )
            .unwrap();
            db.execute("INSERT INTO media_aliases VALUES(?1,?2)", params![id, hash])
                .unwrap();
            db.execute(
                "INSERT INTO media_refs VALUES('artwork',?1,?2)",
                params![id, hash],
            )
            .unwrap();
            db.execute(
                "INSERT INTO artworks VALUES(?1,?2,?3,1,NULL)",
                params![id, json!(id).to_string(), body.to_string()],
            )
            .unwrap();
            (path, pixels)
        };
        let (changed, _) = fixture("keep", 1);
        let (converted, pixels) = fixture("convert", 2);
        let (pinned_path, _) = fixture("pinned", 3);
        db.execute(
            "INSERT INTO operations VALUES('key','owner','media','op','pin','committed',?1,NULL,1)",
            [json!({"alias":"pinned"}).to_string()],
        )
        .unwrap();
        let (plan, _) = storage.disk_convert_preview(90).await.unwrap();
        assert_eq!(plan.len(), 2);
        assert!(changed.is_file() && converted.is_file() && pinned_path.is_file());
        db.execute("UPDATE artworks SET body=json_set(body,'$.favorite',json('true')),revision=2 WHERE id_key='keep'",[]).unwrap();
        let ids = plan.iter().map(|item| item.public.id.clone()).collect();
        let receipt = storage.disk_convert_apply(plan, ids).await.unwrap();
        assert_eq!(receipt.converted.len(), 1);
        assert_eq!(receipt.skipped.len(), 1);
        assert!(receipt.freed_bytes > 0);
        assert!(changed.is_file() && !converted.exists() && pinned_path.is_file());
        let body: String = db
            .query_row(
                "SELECT body FROM artworks WHERE id_key='convert'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["prompt"], "keep exact recipe");
        assert_eq!(body["seed"], 994);
        let media = storage
            .media(body["image_id"].as_str().unwrap())
            .await
            .unwrap();
        assert_eq!(media.mime, "image/webp");
        assert_eq!(
            image::load_from_memory(&fs::read(media.path).unwrap())
                .unwrap()
                .to_rgb8(),
            pixels
        );
        storage.close().await.unwrap();
    }

    #[test]
    fn invalid_png_never_reaches_replacement() {
        let area = tempfile::tempdir().unwrap();
        let path = area.path().join("orig.png");
        let corrupt = b"\x89PNG\r\n\x1a\nincomplete";
        fs::write(&path, corrupt).unwrap();
        assert!(webp(&fs::read(&path).unwrap()).unwrap().is_none());
        assert_eq!(fs::read(path).unwrap(), corrupt);
    }

    #[tokio::test]
    async fn operations_batch_scan_matches_hash_and_quoted_alias_only() {
        let area = tempfile::tempdir().unwrap();
        let storage = Storage::open(area.path().to_owned(), "convert-ops-batch".into(), true)
            .await
            .unwrap();
        let db = Connection::open(area.path().join("huiyu.sqlite3")).unwrap();
        let fixture = |id: &str, seed: u8| {
            let pixels = image::RgbImage::from_fn(256, 256, |x, y| {
                image::Rgb([(x / 32) as u8, (y / 32) as u8, seed])
            });
            let mut png = Cursor::new(Vec::new());
            DynamicImage::ImageRgb8(pixels)
                .write_to(&mut png, image::ImageFormat::Png)
                .unwrap();
            let bytes = png.into_inner();
            let hash = hex::encode(Sha256::digest(&bytes));
            let path = media::object_path(area.path(), &hash).unwrap();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &bytes).unwrap();
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_times(
                    fs::FileTimes::new()
                        .set_modified(SystemTime::now() - Duration::from_secs(100 * 86400)),
                )
                .unwrap();
            let body = json!({"id":id,"image_id":id,"favorite":false,"timestamp":1});
            db.execute(
                "INSERT INTO media_objects VALUES(?1,?2,'image/png')",
                params![hash, bytes.len() as i64],
            )
            .unwrap();
            db.execute("INSERT INTO media_aliases VALUES(?1,?2)", params![id, hash])
                .unwrap();
            db.execute(
                "INSERT INTO media_refs VALUES('artwork',?1,?2)",
                params![id, hash],
            )
            .unwrap();
            db.execute(
                "INSERT INTO artworks VALUES(?1,?2,?3,1,NULL)",
                params![id, json!(id).to_string(), body.to_string()],
            )
            .unwrap();
            (hash, path)
        };

        let (in_hash, in_hash_path) = fixture("op_in_hash", 1);
        let (_in_alias, in_alias_path) = fixture("op_in_alias", 2);
        let (rc_hash, rc_hash_path) = fixture("op_rc_hash", 3);
        let (_rc_alias, rc_alias_path) = fixture("op_rc_alias", 4);
        let (_unquoted, unquoted_path) = fixture("unquoted_free", 5);
        let (_late_bound, late_bound_path) = fixture("late_bound", 6);
        let (_free_ok, free_ok_path) = fixture("free_ok", 7);

        // Ignored null-only row.
        db.execute(
            "INSERT INTO operations VALUES('k0','owner','media','op0','fp0','committed','null',NULL,1)",
            [],
        )
        .unwrap();
        // input_json matches hash.
        db.execute(
            "INSERT INTO operations VALUES('k1','owner','media','op1','fp1','committed',?1,NULL,1)",
            [format!(r#"{{"sha256":"{in_hash}"}}"#)],
        )
        .unwrap();
        // input_json matches quoted alias.
        db.execute(
            "INSERT INTO operations VALUES('k2','owner','media','op2','fp2','committed',?1,NULL,1)",
            [r#"{"alias":"op_in_alias"}"#],
        )
        .unwrap();
        // receipt_json matches hash (with input_json='null').
        db.execute(
            "INSERT INTO operations VALUES('k3','owner','media','op3','fp3','committed','null',?1,1)",
            [format!(r#"{{"digest":"{rc_hash}"}}"#)],
        )
        .unwrap();
        // receipt_json matches quoted alias.
        db.execute(
            "INSERT INTO operations VALUES('k4','owner','media','op4','fp4','committed','null',?1,1)",
            [r#"{"imageId":"op_rc_alias"}"#],
        )
        .unwrap();
        // Unquoted alias embedded inside a larger string must NOT match `"unquoted_free"`.
        db.execute(
            "INSERT INTO operations VALUES('k5','owner','media','op5','fp5','committed',?1,?2,1)",
            [
                r#"{"note":"prefix unquoted_free suffix"}"#,
                r#"{"summary":"still unquoted_free here"}"#,
            ],
        )
        .unwrap();

        let (plan, _) = storage.disk_convert_preview(90).await.unwrap();
        let planned_artworks: HashSet<&str> = plan.iter().map(|c| c.artwork.as_str()).collect();
        assert_eq!(
            planned_artworks,
            HashSet::from(["unquoted_free", "late_bound", "free_ok"])
        );

        // Late operations insert between preview and apply must be caught inside the batch commit.
        db.execute(
            "INSERT INTO operations VALUES('k6','owner','media','op6','fp6','committed','null',?1,2)",
            [r#"{"saved":"late_bound"}"#],
        )
        .unwrap();

        let ids = plan.iter().map(|item| item.public.id.clone()).collect();
        let receipt = storage.disk_convert_apply(plan, ids).await.unwrap();
        assert_eq!(receipt.converted.len(), 2);
        assert_eq!(receipt.skipped.len(), 1);
        assert!(receipt.freed_bytes > 0);
        assert!(in_hash_path.is_file());
        assert!(in_alias_path.is_file());
        assert!(rc_hash_path.is_file());
        assert!(rc_alias_path.is_file());
        assert!(late_bound_path.is_file());
        assert!(!unquoted_path.exists());
        assert!(!free_ok_path.exists());
        storage.close().await.unwrap();
    }
}
