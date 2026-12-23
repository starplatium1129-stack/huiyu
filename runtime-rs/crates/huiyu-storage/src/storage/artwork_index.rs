use super::*;
use rayon::prelude::*;
use rusqlite::{OptionalExtension, params};

// Derived read data. Triggers cover all artwork writers, including migration,
// trash, batch edits and older clients, within their original transaction.
pub(super) fn initialize(db: &Connection) -> Result<()> {
    let transaction = db.unchecked_transaction()?;
    db.execute_batch(include_str!("artwork-index.sql"))?;
    super::artwork_search::initialize(db)?;
    super::gallery_index::initialize(db)?;
    let version = db
        .query_row(
            "SELECT value FROM meta WHERE key='artworkReadIndexVersion'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if version.as_deref() != Some("2") {
        if version.as_deref() == Some("1") {
            // Only tagged rows need the additional search terms. Older or
            // missing gallery facets already enqueue all records on upgrade.
            db.execute_batch(
                "INSERT OR IGNORE INTO artwork_read_dirty
                 SELECT id_key FROM artwork_gallery_facets WHERE facet_kind='tags';",
            )?;
        } else {
            db.execute_batch(
                "DELETE FROM artwork_read_index;
                 INSERT OR IGNORE INTO artwork_read_dirty SELECT id_key FROM artworks;",
            )?;
        }
        db.execute_batch("INSERT OR REPLACE INTO meta VALUES('artworkReadIndexVersion','2');")?;
    }
    transaction.commit()?;
    Ok(())
}

pub(super) fn revision(c: &Context) -> Result<i64> {
    Ok(c.db.query_row(
        "SELECT CAST(value AS INTEGER) FROM meta WHERE key='artworkRevision'",
        [],
        |row| row.get(0),
    )?)
}

enum ReadOutcome {
    Prepare(Option<artwork_search::Search>),
    Continue(artwork_search::Search),
    Complete(Value, bool),
}

pub(super) async fn request(storage: &Storage, command: Value) -> Result<Value> {
    let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
    // The request and its bounded read steps share one immutable command.
    let command = Arc::new(command);
    let mut search = if command["kind"] == "searchArtworks" {
        Some(artwork_search::Search::new(&command)?)
    } else {
        validate_operation_id(&command)?;
        None
    };
    loop {
        let input = command.clone();
        let outcome = storage.read(move |context| {
            let dirty = context.db.prepare_cached("SELECT 1 FROM artwork_read_dirty LIMIT 1")?.exists([])?;
            if dirty || (search.is_some() && artwork_search::small_pending(context)?) {
                return Ok(ReadOutcome::Prepare(search));
            }
            if let Some(search) = search {
                return match search.step(context)? {
                    artwork_search::Step::Continue(next) => Ok(ReadOutcome::Continue(next)),
                    artwork_search::Step::Complete(value) => {
                        Ok(ReadOutcome::Complete(value, !artwork_search::ready(context)?))
                    }
                };
            }
            records::read(context, &input).map(|value| ReadOutcome::Complete(value, false))
        }).await?;
        match outcome {
            ReadOutcome::Prepare(next) => {
                let (reply, result) = oneshot::channel();
                storage.sender.send(Work::PrepareArtworkRead(next.is_some(), cancel.0.clone(), reply))
                    .await.map_err(|_| unavailable())?;
                result.await.map_err(|_| unavailable())??;
                search = next;
            }
            ReadOutcome::Continue(next) => search = Some(next),
            ReadOutcome::Complete(value, warm_search) => {
                if warm_search {
                    artwork_search::warm(storage);
                }
                return Ok(value);
            }
        }
    }
}

pub(super) fn refresh(c: &Context) -> Result<()> {
    while refresh_chunk(c)? {}
    Ok(())
}

struct PreparedArtworkIndex {
    key: String,
    id_json: String,
    summary_json: String,
    timestamp_json: String,
    numeric_time: Option<f64>,
    revision: i64,
    search_text: String,
    facets: Value,
    facets_json: String,
    time: f64,
}

fn prepare_artwork_row(
    key: String,
    id_json: String,
    revision: i64,
    body_json: String,
) -> Result<PreparedArtworkIndex> {
    let body: Value = serde_json::from_str(&body_json)?;
    let id_val: Value = serde_json::from_str(&id_json)?;
    let field_or_null = |name: &str| body.get(name).cloned().unwrap_or(Value::Null);
    let summary = json!({
        "id": id_val,
        "title": field_or_null("title"),
        "sceneTitle": field_or_null("sceneTitle"),
        "scene": field_or_null("scene"),
        "timestamp": field_or_null("timestamp"),
        "size": field_or_null("size"),
    });
    let summary_json = serde_json::to_string(&summary)?;
    let ts_val = body.get("timestamp").unwrap_or(&Value::Null);
    let timestamp_json = serde_json::to_string(ts_val)?;
    let numeric_time = ts_val.as_f64().filter(|v| v.is_finite());

    let facets = super::gallery_index::facets(&body);
    let facets_json = serde_json::to_string(&facets)?;
    let time = super::gallery_index::time(&body);

    const TEXT_FIELDS: [&str; 8] = [
        "title",
        "sceneTitle",
        "scene",
        "character",
        "characterId",
        "story",
        "project",
        "prompt",
    ];
    let tags = facets["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str);
    let mut parts: Vec<&str> = Vec::with_capacity(12);
    for field in TEXT_FIELDS {
        if let Some(s) = body.get(field).and_then(Value::as_str)
            && !s.is_empty()
        {
            parts.push(s);
        }
    }
    for tag in tags {
        if !tag.is_empty() {
            parts.push(tag);
        }
    }
    let search_text = parts.join(" ").to_lowercase();

    Ok(PreparedArtworkIndex {
        key,
        id_json,
        summary_json,
        timestamp_json,
        numeric_time,
        revision,
        search_text,
        facets,
        facets_json,
        time,
    })
}

pub(super) fn refresh_chunk(c: &Context) -> Result<bool> {
    // Bound transient memory and retain finished chunks when first-time indexing
    // is cancelled. Derived writes never change workspace/artwork revisions.
    c.check_cancel()?;
    let keys =
        c.db.prepare_cached("SELECT id_key FROM artwork_read_dirty ORDER BY id_key LIMIT 512")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    if keys.is_empty() {
        return Ok(false);
    }
    c.writer()?;
    let keys_json = serde_json::to_string(&keys)?;
    let transaction = c.db.unchecked_transaction()?;
    // Strip large inline media and recipes inside SQLite in a single pass,
    // instead of 15 separate json_extract/json_type scans per artwork row.
    let mut raw_rows: Vec<(String, String, i64, String)> = Vec::with_capacity(keys.len());
    let mut present_keys = std::collections::HashSet::with_capacity(keys.len());
    {
        let mut source = c.db.prepare_cached(
            "SELECT id_key,id_json,revision,
                json_remove(body,'$.image_data','$.image_url','$.negative','$.negativePrompt','$.negative_prompt','$.generationSnapshot','$.snapshot')
             FROM artworks
             WHERE id_key IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL",
        )?;
        let mut rows = source.query([&keys_json])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let key: String = row.get(0)?;
            present_keys.insert(key.clone());
            raw_rows.push((key, row.get(1)?, row.get(2)?, row.get(3)?));
        }
    }
    c.check_cancel()?;

    let prepared: Vec<PreparedArtworkIndex> = if raw_rows.len() >= 32 {
        raw_rows
            .into_par_iter()
            .map(|(k, id_json, rev, body_json)| prepare_artwork_row(k, id_json, rev, body_json))
            .collect::<Result<Vec<_>>>()?
    } else {
        raw_rows
            .into_iter()
            .map(|(k, id_json, rev, body_json)| prepare_artwork_row(k, id_json, rev, body_json))
            .collect::<Result<Vec<_>>>()?
    };
    c.check_cancel()?;

    // Batch-clear old facets for the entire chunk once, then insert fresh facets.
    c.db.prepare_cached(
        "DELETE FROM artwork_gallery_facets WHERE id_key IN (SELECT value FROM json_each(?1))",
    )?
    .execute([&keys_json])?;

    let mut upsert_gallery =
        c.db.prepare_cached("INSERT OR REPLACE INTO artwork_gallery_index VALUES(?1,?2,?3)")?;
    let mut insert_facet = c.db.prepare_cached(
        "INSERT OR IGNORE INTO artwork_gallery_facets VALUES(?1,?2,?3,?4)",
    )?;
    // UPSERT's DO UPDATE forces ABORT even inside the search trigger's
    // INSERT OR IGNORE. A second edit before FTS catches up would then
    // block every gallery read. Keep the rowid and the pending search job.
    let mut insert_read = c.db.prepare_cached(
        "INSERT INTO artwork_read_index VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(id_key) DO NOTHING",
    )?;
    let mut update_read = c.db.prepare_cached(
        "UPDATE artwork_read_index SET id_json=?2,summary=?3,timestamp_json=?4,
         numeric_time=?5,revision=?6,search_text=?7 WHERE id_key=?1",
    )?;

    for item in &prepared {
        c.check_cancel()?;
        upsert_gallery.execute(params![&item.key, &item.facets_json, item.time])?;
        super::gallery_index::insert_facets_with(&mut insert_facet, &item.key, &item.facets, item.time)?;
        let values = params![
            &item.key,
            &item.id_json,
            &item.summary_json,
            &item.timestamp_json,
            item.numeric_time,
            item.revision,
            &item.search_text
        ];
        if insert_read.execute(values)? == 0 {
            update_read.execute(values)?;
        }
    }
    drop(upsert_gallery);
    drop(insert_facet);
    drop(insert_read);
    drop(update_read);

    if present_keys.len() < keys.len() {
        let mut del_read = c.db.prepare_cached("DELETE FROM artwork_read_index WHERE id_key=?")?;
        let mut del_gallery =
            c.db.prepare_cached("DELETE FROM artwork_gallery_index WHERE id_key=?")?;
        for key in &keys {
            if !present_keys.contains(key) {
                del_read.execute([key])?;
                del_gallery.execute([key])?;
            }
        }
    }
    c.db.prepare_cached(
        "DELETE FROM artwork_read_dirty WHERE id_key IN (SELECT value FROM json_each(?1))",
    )?
    .execute([&keys_json])?;
    transaction.commit()?;
    Ok(true)
}
