use super::*;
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

pub(super) fn refresh_chunk(c: &Context) -> Result<bool> {
    // Bound transient memory and retain finished chunks when first-time indexing
    // is cancelled. Derived writes never change workspace/artwork revisions.
    c.check_cancel()?;
    let keys =
        c.db.prepare_cached("SELECT id_key FROM artwork_read_dirty ORDER BY id_key LIMIT 128")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    if keys.is_empty() {
        return Ok(false);
    }
    c.writer()?;
    let transaction = c.db.unchecked_transaction()?;
    let mut source = c.db.prepare_cached(
            "SELECT id_json,json_object('id',json(id_json),'title',body -> '$.title',
                'sceneTitle',body -> '$.sceneTitle','scene',body -> '$.scene',
                'timestamp',body -> '$.timestamp','size',body -> '$.size'),revision,body -> '$.timestamp',
             CASE WHEN json_type(body,'$.title')='text' THEN json_extract(body,'$.title') END,
             CASE WHEN json_type(body,'$.sceneTitle')='text' THEN json_extract(body,'$.sceneTitle') END,
             CASE WHEN json_type(body,'$.scene')='text' THEN json_extract(body,'$.scene') END,
             CASE WHEN json_type(body,'$.character')='text' THEN json_extract(body,'$.character') END,
             CASE WHEN json_type(body,'$.characterId')='text' THEN json_extract(body,'$.characterId') END,
             CASE WHEN json_type(body,'$.story')='text' THEN json_extract(body,'$.story') END,
             CASE WHEN json_type(body,'$.project')='text' THEN json_extract(body,'$.project') END,
             CASE WHEN json_type(body,'$.prompt')='text' THEN json_extract(body,'$.prompt') END,
             json_remove(body,'$.image_data','$.image_url','$.prompt','$.negative','$.negativePrompt','$.negative_prompt','$.generationSnapshot','$.snapshot')
             FROM artworks WHERE id_key=? AND deleted_at IS NULL",
        )?;
    // UPSERT's DO UPDATE forces ABORT even inside the search trigger's
    // INSERT OR IGNORE. A second edit before FTS catches up would then
    // block every gallery read. Keep the rowid and the pending search job.
    let mut insert = c.db.prepare_cached(
        "INSERT INTO artwork_read_index VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(id_key) DO NOTHING",
    )?;
    let mut update = c.db.prepare_cached(
        "UPDATE artwork_read_index SET id_json=?2,summary=?3,timestamp_json=?4,
         numeric_time=?5,revision=?6,search_text=?7 WHERE id_key=?1",
    )?;
    for key in keys {
        c.check_cancel()?;
        let mut rows = source.query([&key])?;
        if let Some(row) = rows.next()? {
            // Project before decoding: legacy inline images and recipes stay
            // inside SQLite. Borrow text until its normalized copy is ready.
            let timestamp = row
                .get::<_, Option<String>>(3)?
                .unwrap_or_else(|| "null".into());
            let numeric = serde_json::from_str::<Value>(&timestamp)?
                .as_f64()
                .filter(|v| v.is_finite());
            let mut fields = [""; 8];
            for (index, field) in fields.iter_mut().enumerate() {
                if !matches!(row.get_ref(index + 4)?, rusqlite::types::ValueRef::Null) {
                    *field = text_column(row, index + 4)?;
                }
            }
            let body: Value = serde_json::from_str(text_column(row, 12)?)?;
            let facets = super::gallery_index::facets(&body);
            let tags = facets["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str);
            let text = fields
                .into_iter()
                .chain(tags)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            let time = super::gallery_index::time(&body);
            c.db.prepare_cached("INSERT OR REPLACE INTO artwork_gallery_index VALUES(?1,?2,?3)")?
                .execute(params![key, serde_json::to_string(&facets)?, time])?;
            super::gallery_index::write_facets(&c.db, &key, &facets, time)?;
            let values = params![
                key,
                text_column(row, 0)?,
                text_column(row, 1)?,
                timestamp,
                numeric,
                row.get::<_, i64>(2)?,
                text
            ];
            if insert.execute(values)? == 0 {
                update.execute(values)?;
            }
        } else {
            c.db.prepare_cached("DELETE FROM artwork_read_index WHERE id_key=?")?
                .execute([&key])?;
            c.db.prepare_cached("DELETE FROM artwork_gallery_index WHERE id_key=?")?
                .execute([&key])?;
            c.db.prepare_cached("DELETE FROM artwork_gallery_facets WHERE id_key=?")?
                .execute([&key])?;
        }
        drop(rows);
        c.db.execute("DELETE FROM artwork_read_dirty WHERE id_key=?", [&key])?;
    }
    drop(insert);
    drop(update);
    drop(source);
    transaction.commit()?;
    Ok(true)
}
