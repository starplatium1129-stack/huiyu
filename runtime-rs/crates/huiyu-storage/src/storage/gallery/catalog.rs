use super::*;
use std::collections::HashSet;

struct CatalogEntry {
    revision: i64,
    counts: Value,
    directory: Option<Value>,
}

pub(in crate::storage) struct CatalogCache {
    catalog: Option<CatalogEntry>,
    search: Option<(i64, Option<Arc<search_index::GallerySearchIndex>>)>,
}

pub(super) fn get_or_build_search(
    c: &Context,
    revision: i64,
) -> Result<Option<Arc<search_index::GallerySearchIndex>>> {
    {
        let guard = c
            .gallery_catalog
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cache) = guard.as_ref()
            && let Some((cached_rev, index)) = &cache.search
            && *cached_rev == revision
        {
            return Ok(index.clone());
        }
    }
    let built = search_index::GallerySearchIndex::build(c)?.map(Arc::new);
    let mut guard = c
        .gallery_catalog
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match guard.as_mut() {
        Some(cache) => {
            if cache
                .search
                .as_ref()
                .is_none_or(|(rev, _)| *rev < revision)
            {
                cache.search = Some((revision, built.clone()));
            }
        }
        None => {
            *guard = Some(CatalogCache {
                catalog: None,
                search: Some((revision, built.clone())),
            });
        }
    }
    Ok(built)
}

pub(in crate::storage) fn read(c: &Context, projection: &Value) -> Result<Value> {
    let counts_only = projection == "counts";
    let include_seeds = projection.is_null();
    if !counts_only && !include_seeds && projection != "filters" {
        return Err(invalid("Unknown gallery projection"));
    }
    let revision = artwork_index::revision(c)?;
    let projects = (!counts_only).then(|| project_version(c)).transpose()?;
    let lock = || {
        c.gallery_catalog
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    if let Some(cache) = lock().as_ref()
        && let Some(entry) = cache
            .catalog
            .as_ref()
            .filter(|entry| entry.revision == revision)
    {
        if counts_only {
            return Ok(entry.counts.clone());
        }
        if let Some(directory) = &entry.directory
            && directory["projectsVersion"].as_str() == projects.as_deref()
            && directory["generation"].get("seed").is_some() == include_seeds
        {
            return Ok(directory.clone());
        }
    }
    // Home only consumes counts. Skip cover ranking, recipe decoding, albums and seed lists.
    let Some(projects) = projects else {
        // Stream GROUP BY directly from clustered PK `(facet_kind, facet_value, ...)`
        // with zero temporary B-trees, then sort the compact character list in Rust.
        let mut char_rows: Vec<(String, i64)> = {
            let mut stmt = c.db.prepare_cached(
                "SELECT facet_value,count(*) FROM artwork_gallery_facets
                 WHERE facet_kind='characters' GROUP BY facet_value",
            )?;
            stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let unassigned: i64 = c
            .db
            .prepare_cached(
                "SELECT count(*) FROM artwork_gallery_facets WHERE facet_kind='characters_unassigned'",
            )?
            .query_row([], |row| row.get(0))?;
        if unassigned > 0 {
            char_rows.push(("__unassigned__".into(), unassigned));
        }
        char_rows.sort_by(|a, b| {
            (a.0 == "__unassigned__")
                .cmp(&(b.0 == "__unassigned__"))
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.0.cmp(&b.0))
        });
        let characters: Vec<Value> = char_rows
            .into_iter()
            .map(|(id, count)| json!({"id": id, "count": count}))
            .collect();
        let counts = json!({"total":count(c, &Filter::default())?,"characters":characters});
        let mut guard = lock();
        let cache = guard.get_or_insert_with(|| CatalogCache {
            catalog: None,
            search: None,
        });
        if cache
            .catalog
            .as_ref()
            .is_none_or(|entry| entry.revision < revision)
        {
            cache.catalog = Some(CatalogEntry {
                revision,
                counts: counts.clone(),
                directory: None,
            });
        }
        return Ok(counts);
    };
    let value = directory(c, revision, &projects, include_seeds)?;
    let characters = value["characters"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| json!({"id":row["id"],"count":row["count"]}))
        .collect::<Vec<_>>();
    let counts = json!({"total":value["total"],"characters":characters});
    let mut guard = lock();
    let cache = guard.get_or_insert_with(|| CatalogCache {
        catalog: None,
        search: None,
    });
    cache.catalog = Some(CatalogEntry {
        revision,
        counts,
        directory: Some(value.clone()),
    });
    Ok(value)
}

fn load_cover_records(c: &Context, keys: &HashSet<String>) -> Result<HashMap<String, Value>> {
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let key_list: Vec<&str> = keys.iter().map(String::as_str).collect();
    let keys_json = serde_json::to_string(&key_list)?;
    let mut lookup = c.db.prepare_cached(
        "SELECT id_json,body,revision,deleted_at,id_key FROM artworks
         WHERE id_key IN (SELECT value FROM json_each(?1))",
    )?;
    let mut rows = lookup.query([keys_json])?;
    let mut covers = HashMap::with_capacity(keys.len());
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let key: String = row.get(4)?;
        covers.insert(key, records::decode_gallery_artwork(row)?);
    }
    Ok(covers)
}

fn directory(c: &Context, revision: i64, projects: &str, include_seeds: bool) -> Result<Value> {
    // Single covering scan over `artwork_gallery_facets` (PRIMARY KEY starts with
    // `(facet_kind, facet_value, ...)` so SQLite groups in index order with zero sort).
    let mut gen_fields: HashMap<&str, (Vec<(String, i64)>, i64)> = FIELDS
        .into_iter()
        .filter(|&field| include_seeds || field != "seed")
        .map(|field| (field, (Vec::new(), 0i64)))
        .collect();
    let mut tag_rows: Vec<(String, i64)> = Vec::new();
    let mut char_rows: Vec<(String, String, i64)> = Vec::new(); // (facet_kind, group_id, count)
    {
        // When `include_seeds` is false, enumerate the 9 non-seed facet kinds so
        // SQLite seeks their clustered PK ranges directly and skips the entire
        // high-cardinality `generation.seed` B-tree range.
        let sql = if include_seeds {
            "SELECT facet_kind,facet_value,count(*)
             FROM artwork_gallery_facets
             GROUP BY facet_kind,facet_value"
        } else {
            "SELECT facet_kind,facet_value,count(*)
             FROM artwork_gallery_facets
             WHERE facet_kind IN (
                 'characters','characters_unassigned','tags','generation_missing',
                 'generation.engine','generation.model','generation.outfit',
                 'generation.size','generation.reviewState'
             )
             GROUP BY facet_kind,facet_value"
        };
        let mut stmt = c.db.prepare_cached(sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let kind = text_column(row, 0)?;
            let value = text_column(row, 1)?;
            let cnt: i64 = row.get(2)?;
            if kind == "tags" {
                tag_rows.push((value.to_owned(), cnt));
            } else if kind == "characters" {
                char_rows.push(("characters".into(), value.to_owned(), cnt));
            } else if kind == "characters_unassigned" {
                char_rows.push(("characters_unassigned".into(), "__unassigned__".into(), cnt));
            } else if kind == "generation_missing" {
                if let Some((_, missing)) = gen_fields.get_mut(value) {
                    *missing = cnt;
                }
            } else if let Some(field) = kind.strip_prefix("generation.")
                && let Some((options, _)) = gen_fields.get_mut(field)
            {
                options.push((value.to_owned(), cnt));
            }
        }
    }

    let mut generation = json!({});
    for (field, (mut options, missing)) in gen_fields {
        options.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let mut list: Vec<Value> = options
            .into_iter()
            .map(|(v, cnt)| json!({"value": format!("v:{v}"), "count": cnt}))
            .collect();
        list.push(json!({"value": "missing", "count": missing}));
        generation[field] = Value::Array(list);
    }

    tag_rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let tags = Value::Array(
        tag_rows
            .into_iter()
            .map(|(v, cnt)| json!({"value": v, "count": cnt}))
            .collect(),
    );

    char_rows.sort_by(|a, b| {
        (a.1 == "__unassigned__")
            .cmp(&(b.1 == "__unassigned__"))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.1.cmp(&b.1))
    });

    // Fetch top-3 cover keys per character via O(log N) clustered PK prefix seeks
    // instead of window-sorting all 10k+ character facet rows.
    let mut needed_cover_keys: HashSet<String> = HashSet::new();
    let mut char_cover_keys: Vec<(String, i64, Vec<String>)> = Vec::with_capacity(char_rows.len());
    {
        let mut top3 = c.db.prepare_cached(
            "SELECT id_key FROM artwork_gallery_facets
             WHERE facet_kind=?1 AND facet_value=?2
             ORDER BY time DESC,id_key LIMIT 3",
        )?;
        for (facet_kind, group_id, cnt) in char_rows {
            c.check_cancel()?;
            let facet_val = if facet_kind == "characters_unassigned" {
                ""
            } else {
                group_id.as_str()
            };
            let keys: Vec<String> = top3
                .query_map(rusqlite::params![facet_kind, facet_val], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for k in &keys {
                needed_cover_keys.insert(k.clone());
            }
            char_cover_keys.push((group_id, cnt, keys));
        }
    }

    // Manual album counts & top-3 covers in one linear scan without joining artwork_read_index
    // or materializing a SQLite window sort.
    let mut manual_stats: HashMap<String, (i64, Vec<(f64, String)>)> = HashMap::new();
    {
        let mut stmt = c.db.prepare_cached(
            "SELECT p.id_key,g.id_key,g.time
             FROM projects p
             JOIN project_artworks m ON m.project_key=p.id_key
             JOIN artwork_gallery_index g ON g.id_key=m.artwork_key
             WHERE json_type(p.body,'$.smartRule') IS NULL",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let pid: String = row.get(0)?;
            let aid: String = row.get(1)?;
            let time: f64 = row.get(2)?;
            let entry = manual_stats.entry(pid).or_insert_with(|| (0, Vec::with_capacity(4)));
            entry.0 += 1;
            let top = &mut entry.1;
            let pos = top
                .iter()
                .position(|(t, k)| time > *t || (time == *t && aid < *k));
            if let Some(idx) = pos {
                top.insert(idx, (time, aid));
                if top.len() > 3 {
                    top.pop();
                }
            } else if top.len() < 3 {
                top.push((time, aid));
            }
        }
    }
    for (_, top) in manual_stats.values() {
        for (_, k) in top {
            needed_cover_keys.insert(k.clone());
        }
    }

    // Batch-decode all unique character + manual album cover records once.
    let mut covers = load_cover_records(c, &needed_cover_keys)?;

    let characters: Vec<Value> = char_cover_keys
        .into_iter()
        .map(|(id, cnt, keys)| {
            let cover_ids: Vec<Value> = keys
                .into_iter()
                .filter_map(|k| covers.get(&k).map(|rec| rec["id"].clone()))
                .collect();
            json!({"id": id, "count": cnt, "coverIds": cover_ids})
        })
        .collect();

    let mut albums = Vec::new();
    let mut stmt = c.db.prepare_cached(
        "SELECT id_key,json_type(body,'$.smartRule') IS NOT NULL FROM projects ORDER BY id_key",
    )?;
    let ids = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, smart) in ids {
        c.check_cancel()?;
        let value = if smart {
            let f = filter(c, &json!({"projectId":id}))?;
            let mut cover_ids = Vec::new();
            for item in items(c, &f, 3)? {
                cover_ids.push(item.record["id"].clone());
                covers.insert(item.key, item.record);
            }
            json!({"id":id,"count":count(c,&f)?,"coverIds":cover_ids})
        } else if let Some((cnt, top)) = manual_stats.remove(&id) {
            let cover_ids: Vec<Value> = top
                .into_iter()
                .filter_map(|(_, k)| covers.get(&k).map(|rec| rec["id"].clone()))
                .collect();
            json!({"id":id,"count":cnt,"coverIds":cover_ids})
        } else {
            json!({"id":id,"count":0,"coverIds":[]})
        };
        albums.push(value);
    }

    let total = count(c, &Filter::default())?;
    let favorite_count: i64 = c.db.prepare_cached(
        "SELECT count(*) FROM artwork_gallery_index WHERE json_extract(facets,'$.favorite')=1",
    )?
    .query_row([], |r| r.get(0))?;

    Ok(json!({
        "revision": revision,
        "projectsVersion": projects,
        "total": total,
        "favoriteCount": favorite_count,
        "tags": tags,
        "generation": generation,
        "albums": albums,
        "characters": characters,
        "covers": covers.into_values().collect::<Vec<_>>()
    }))
}
