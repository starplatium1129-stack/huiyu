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

pub(in crate::storage) struct Prepared {
    input: Conversion,
    output: tempfile::NamedTempFile,
    webp_hash: String,
    _permit: OwnedSemaphorePermit,
    pub reply: oneshot::Sender<Result<Option<u64>>>,
}

struct Artwork {
    key: String,
    revision: i64,
    alias: String,
    body: serde_json::Value,
}

fn eligible(db: &Connection, hash: &str) -> Result<Option<Artwork>> {
    let record: Option<(String, i64, String, String)> = db
        .prepare_cached(
            "SELECT a.id_key,a.revision,al.alias,a.body FROM media_objects m
         JOIN media_refs r ON r.hash=m.hash AND r.owner_kind='artwork'
         JOIN artworks a ON a.id_key=r.owner_id AND a.deleted_at IS NULL
         JOIN media_aliases al ON al.hash=m.hash
         WHERE m.hash=?1 AND m.mime='image/png'
         AND (SELECT COUNT(*) FROM media_refs WHERE hash=?1)=1
         AND (SELECT COUNT(*) FROM media_aliases WHERE hash=?1)=1
         AND NOT EXISTS(SELECT 1 FROM leases WHERE hash=?1)",
        )?
        .query_row([hash], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()?;
    let Some((key, revision, alias, raw)) = record else {
        return Ok(None);
    };
    let body: serde_json::Value = serde_json::from_str(&raw)?;
    if body["image_id"] != alias
        || gallery_index::facets(&body)["favorite"] != false
        || alias.is_empty()
        || alias.len() > 128
        || !alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Ok(None);
    }
    // A task or save receipt owns the exact source bytes. Never rebind those
    // aliases. Only standalone old gallery entries are eligible.
    let bound: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM operations
            WHERE instr(input_json,?1)>0 OR instr(receipt_json,?1)>0
               OR instr(input_json,?2)>0 OR instr(receipt_json,?2)>0)
         OR EXISTS(SELECT 1 FROM studio_versions WHERE media_alias=?3)",
        )?
        .query_row(params![hash, format!("\"{alias}\""), alias], |r| r.get(0))?;
    Ok((!bound).then_some(Artwork {
        key,
        revision,
        alias,
        body,
    }))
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
           AND NOT EXISTS(SELECT 1 FROM leases WHERE hash=m.hash)",
    )?;
    struct PreCandidate {
        relative: PathBuf,
        hash: String,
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
    let mut seen = 0usize;
    for row in rows {
        let (hash, bytes_i64, key, revision, alias, raw) = row?;
        if bytes_i64 <= 0 || !media::valid_hash(&hash) {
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
        seen += 1;
        if seen > 32 {
            partial = true;
            break;
        }
        let Ok(body) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if body["image_id"] != alias
            || gallery_index::facets(&body)["favorite"] != false
            || alias.is_empty()
            || alias.len() > 128
            || !alias
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            continue;
        }
        let bound: bool = connection
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM operations
                WHERE instr(input_json,?1)>0 OR instr(receipt_json,?1)>0
                   OR instr(input_json,?2)>0 OR instr(receipt_json,?2)>0)
             OR EXISTS(SELECT 1 FROM studio_versions WHERE media_alias=?3)",
            )?
            .query_row(params![hash, format!("\"{alias}\""), alias], |r| r.get(0))?;
        if bound {
            continue;
        }
        pre.push(PreCandidate {
            relative,
            hash,
            bytes,
            identity,
            version,
            revision,
            artwork: key,
        });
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
            input,
            output,
            webp_hash,
            _permit,
            reply,
        } = self;
        // Use the same owner, epoch and FULL commit barrier as the save path.
        // New bytes reach their object path first; failed commits cannot delete
        // the original. Normal object GC later reclaims any unpublished object.
        let result = c.durable(|c| c.transaction(|c| {
            if !pinned(&c.root,&input)? { return Ok(false); }
            let Some(mut art) = eligible(&c.db,&input.hash)? else { return Ok(false) };
            if art.key != input.artwork || art.revision != input.revision { return Ok(false); }
            let target = media::object_path(&c.root,&webp_hash)?;
            if target.exists() { return Ok(false); }
            fs::create_dir_all(target.parent().expect("object parent"))?;
            let target = media::object_path(&c.root,&webp_hash)?;
            let _file = output.persist_noclobber(&target).map_err(|e| e.error)?;
            schema::sync_dir(target.parent().expect("object parent"))?;
            let alias = format!("webp-{}",uuid::Uuid::new_v4());
            c.db.execute("INSERT INTO media_objects VALUES(?1,?2,'image/webp')", params![webp_hash,input.output_bytes as i64])?;
            c.db.execute("INSERT INTO media_aliases VALUES(?1,?2)", params![alias,webp_hash])?;
            c.db.execute("UPDATE media_refs SET hash=?1 WHERE owner_kind='artwork' AND owner_id=?2 AND hash=?3",
                params![webp_hash,art.key,input.hash])?;
            art.body["image_id"] = json!(alias);
            let revision = c.next_revision()?;
            c.db.execute("UPDATE artworks SET body=?1,revision=?2 WHERE id_key=?3",
                params![stringify(&art.body),revision,art.key])?;
            c.db.execute("DELETE FROM media_aliases WHERE alias=?1 AND hash=?2",params![art.alias,input.hash])?;
            c.db.execute("DELETE FROM media_objects WHERE hash=?1",[&input.hash])?;
            Ok(true)
        }));
        let result = result.map(|committed| {
            committed.then(|| {
                if pinned(&c.root, &input).unwrap_or(false)
                    && managed_path(&c.root, &input.relative)
                        .ok()
                        .is_some_and(|path| fs::remove_file(path).is_ok())
                {
                    input.public.bytes.saturating_sub(input.output_bytes)
                } else {
                    0
                }
            })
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
        let mut receipt = DiskCleanupReceipt::default();
        for row in rows
            .into_iter()
            .filter(|r| choices.contains(r.public.id.as_str()))
        {
            let id = row.public.id.clone();
            let root = self.root.clone();
            let permit = self.result_writes.acquire(false).await?;
            let (reply, outcome) = oneshot::channel();
            let prepared = blocking(move || {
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
                Ok(Some(Prepared {
                    input: row,
                    output,
                    webp_hash,
                    _permit: permit,
                    reply,
                }))
            })
            .await;
            match prepared {
                Ok(Some(prepared)) => {
                    self.sender
                        .send(Work::DiskConversion(prepared))
                        .await
                        .map_err(|_| crate::storage::unavailable())?;
                    match outcome
                        .await
                        .map_err(|_| crate::storage::commit_unknown())??
                    {
                        Some(freed) => {
                            receipt.converted.push(id);
                            receipt.freed_bytes += freed;
                        }
                        None => receipt.skipped.push(id),
                    }
                }
                _ => receipt.skipped.push(id),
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
}
