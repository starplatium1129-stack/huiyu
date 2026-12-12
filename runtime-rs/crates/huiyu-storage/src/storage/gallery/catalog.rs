use super::*;

pub(in crate::storage) struct CatalogCache {
    revision: i64,
    counts: Value,
    directory: Option<Value>,
}

fn generation(c: &Context, include_seeds: bool) -> Result<Value> {
    let mut fields: HashMap<_, _> = FIELDS
        .into_iter()
        .filter(|&field| include_seeds || field != "seed")
        .map(|field| (field, (Vec::new(), 0i64)))
        .collect();
    let mut statement = c.db.prepare_cached(
        "SELECT facet_kind,facet_value,count(*)
         FROM artwork_gallery_facets
         WHERE facet_kind IN ('generation.engine','generation.model','generation.outfit',?1,'generation.size','generation.reviewState','generation_missing')
         GROUP BY facet_kind,facet_value
         ORDER BY facet_kind,count(*) DESC,facet_value",
    )?;
    let mut rows = statement.query([include_seeds.then_some("generation.seed")])?;
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let kind: String = row.get(0)?;
        let value: String = row.get(1)?;
        let count: i64 = row.get(2)?;
        if kind == "generation_missing" {
            if let Some((_, missing)) = fields.get_mut(value.as_str()) {
                *missing = count;
            }
        } else if let Some(field) = kind.strip_prefix("generation.")
            && let Some((options, _)) = fields.get_mut(field)
        {
            options.push(json!({"value":format!("v:{value}"),"count":count}));
        }
    }
    let mut result = json!({});
    for (field, (mut options, missing)) in fields {
        options.push(json!({"value":"missing","count":missing}));
        result[field] = Value::Array(options);
    }
    Ok(result)
}
fn buckets(c: &Context, kind: &str) -> Result<Value> {
    let mut stmt = c.db.prepare_cached(
        "SELECT facet_value,count(*) FROM artwork_gallery_facets WHERE facet_kind=?1 GROUP BY facet_value ORDER BY count(*) DESC,facet_value",
    )?;
    let values = stmt
        .query_map([kind], |r| {
            Ok(json!({"value":r.get::<_,String>(0)?,"count":r.get::<_,i64>(1)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(values.into())
}

fn grouped(
    c: &Context,
    members: &str,
    covers: &mut HashMap<String, Value>,
) -> Result<HashMap<String, Value>> {
    // Rank IDs first: only the three covers per group decode artwork bodies.
    let sql = format!("WITH members AS ({members}), ranked AS (
        SELECT group_id,id_key,count(*) OVER(PARTITION BY group_id) AS total,
        row_number() OVER(PARTITION BY group_id ORDER BY time DESC,id_key) AS position FROM members)
        SELECT a.id_json,{},a.revision,a.deleted_at,r.id_key,r.group_id,r.total
        FROM ranked r JOIN artworks a USING(id_key) WHERE r.position<=3 ORDER BY r.group_id,r.position", records::GALLERY_BODY);
    let mut statement = c.db.prepare(&sql)?;
    let mut rows = statement.query([])?;
    let mut groups = HashMap::new();
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let record = records::decode_artwork(row)?;
        let key: String = row.get(4)?;
        let id: String = row.get(5)?;
        let count: i64 = row.get(6)?;
        let group = groups
            .entry(id.clone())
            .or_insert_with(|| json!({"id":id,"count":count,"coverIds":[]}));
        group["coverIds"]
            .as_array_mut()
            .unwrap()
            .push(record["id"].clone());
        covers.insert(key, record);
    }
    Ok(groups)
}

const CHARACTER_MEMBERS: &str = "SELECT CASE WHEN f.facet_kind='characters_unassigned' THEN '__unassigned__' ELSE f.facet_value END AS group_id,f.id_key,f.time FROM artwork_gallery_facets f WHERE f.facet_kind IN ('characters','characters_unassigned')";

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
    if let Some(cache) = lock().as_ref().filter(|cache| cache.revision == revision) {
        if counts_only {
            return Ok(cache.counts.clone());
        }
        if let Some(directory) = &cache.directory
            && directory["projectsVersion"].as_str() == projects.as_deref()
            && directory["generation"].get("seed").is_some() == include_seeds
        {
            return Ok(directory.clone());
        }
    }
    // Home only consumes counts. Skip cover ranking, recipe decoding, albums and seed lists.
    let Some(projects) = projects else {
        let mut stmt = c.db.prepare_cached(&format!(
            "SELECT group_id,count(*) FROM ({CHARACTER_MEMBERS}) GROUP BY group_id
             ORDER BY group_id='__unassigned__',count(*) DESC,group_id"
        ))?;
        let characters = stmt
            .query_map([], |row| {
                Ok(json!({"id":row.get::<_,String>(0)?,"count":row.get::<_,i64>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let counts = json!({"total":count(c, &Filter::default())?,"characters":characters});
        let mut cache = lock();
        if cache.as_ref().is_none_or(|entry| entry.revision < revision) {
            *cache = Some(CatalogCache {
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
    *lock() = Some(CatalogCache {
        revision,
        counts,
        directory: Some(value.clone()),
    });
    Ok(value)
}

fn directory(c: &Context, revision: i64, projects: &str, include_seeds: bool) -> Result<Value> {
    let generation = generation(c, include_seeds)?;
    let mut covers = HashMap::new();
    let mut manual = grouped(
        c,
        "SELECT p.id_key AS group_id,g.id_key,g.time FROM projects p JOIN project_artworks m ON m.project_key=p.id_key JOIN artwork_gallery_index g ON g.id_key=m.artwork_key JOIN artwork_read_index i ON i.id_key=g.id_key WHERE json_type(p.body,'$.smartRule') IS NULL",
        &mut covers,
    )?;
    let mut characters = grouped(c, CHARACTER_MEMBERS, &mut covers)?
        .into_values()
        .collect::<Vec<_>>();
    characters.sort_by(|a, b| {
        (a["id"] == "__unassigned__")
            .cmp(&(b["id"] == "__unassigned__"))
            .then_with(|| b["count"].as_i64().cmp(&a["count"].as_i64()))
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });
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
            let mut ids = Vec::new();
            for item in items(c, &f, 3)? {
                ids.push(item.record["id"].clone());
                covers.insert(item.key, item.record);
            }
            json!({"id":id,"count":count(c,&f)?,"coverIds":ids})
        } else {
            manual
                .remove(&id)
                .unwrap_or_else(|| json!({"id":id,"count":0,"coverIds":[]}))
        };
        albums.push(value);
    }
    Ok(
        json!({"revision":revision,"projectsVersion":projects,"total":count(c,&Filter::default())?,
        "favoriteCount":count(c,&filter(c,&json!({"favoriteOnly":true}))?)?,"tags":buckets(c,"tags")?,"generation":generation,
        "albums":albums,"characters":characters,"covers":covers.into_values().collect::<Vec<_>>()}),
    )
}
