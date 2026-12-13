mod catalog;
pub(super) use catalog::{CatalogCache, read as catalog};

use super::*;
use gallery_index::FIELDS;
use huiyu_core::search_semantics::{TermGroup, expand_query, score_text};
use rusqlite::{params_from_iter, types::Value as SqlValue};

const FROM: &str = "artwork_gallery_index g JOIN artwork_read_index i USING(id_key)";
const RANK_WINDOW: usize = 500;

#[derive(Default)]
struct Filter {
    clauses: Vec<String>,
    facets: usize,
    values: Vec<SqlValue>,
    groups: Vec<TermGroup>,
}
impl Filter {
    fn and(&mut self, sql: impl Into<String>) {
        self.clauses.push(sql.into());
    }
    fn bind(&mut self, value: impl Into<String>) {
        self.values.push(SqlValue::Text(value.into()));
    }
    fn sql(&self) -> String {
        if self.clauses.is_empty() {
            "1".into()
        } else {
            self.clauses.join(" AND ")
        }
    }
    fn source(&self) -> String {
        // Each facet is unique per (kind, value, time, id). Joining on both
        // time and id preserves one row per artwork even for intersections.
        let mut from = FROM.to_owned();
        for i in 0..self.facets {
            from.push_str(&format!(" JOIN artwork_gallery_facets m{i} USING(id_key,time)"));
        }
        from
    }
    fn order(&self) -> &'static str {
        // The first selected facet already has (time DESC, id_key) order.
        // Take the visible page without materializing and sorting all IDs.
        if self.facets == 0 { "g" } else { "m0" }
    }
    fn member(&mut self, path: &str, value: &str) {
        if value.is_empty() {
            return;
        }
        let (kind, value) = if path == "characters" && value == "__unassigned__" {
            ("characters_unassigned", "")
        } else {
            (path, value)
        };
        let i = self.facets;
        self.facets += 1;
        self.and(format!("m{i}.facet_kind=? AND m{i}.facet_value=?"));
        self.bind(kind);
        self.bind(value);
    }
    fn manual(&mut self, id: &str) {
        if id.is_empty() {
            return;
        }
        // Both subqueries are independent of the gallery row. Read the indexed
        // membership once; never parse a large history_ids array per candidate.
        self.and("g.id_key IN (SELECT artwork_key FROM project_artworks WHERE project_key=?)");
        self.bind(id);
        self.and("EXISTS(SELECT 1 FROM projects WHERE id_key=? AND json_type(body,'$.smartRule') IS NULL)");
        self.bind(id);
    }
    fn search(&mut self, search: &str, indexed: bool) {
        let search = search.to_lowercase();
        let unique: std::collections::BTreeSet<_> = search.split_whitespace().collect();
        let terms: Vec<_> = unique.into_iter().map(str::to_owned).collect();
        if indexed && !terms.is_empty() {
            let (table, anchor) = artwork_search::anchor(&terms);
            self.and(format!(
                "i.rowid IN (SELECT rowid FROM {table} WHERE {table} MATCH ?)"
            ));
            self.bind(anchor);
        }
        // Long pasted searches must not exceed SQLite's expression depth.
        if terms.len() > 32 {
            self.and("NOT EXISTS(SELECT 1 FROM json_each(?) term WHERE instr(i.search_text,term.value)=0)");
            self.bind(serde_json::to_string(&terms).expect("strings serialize to JSON"));
            return;
        }
        for term in terms {
            self.and("instr(i.search_text,?)>0");
            self.bind(term);
        }
    }
    fn semantic_search(&mut self, search: &str, indexed: bool) {
        let groups = expand_query(search, true);
        if groups.is_empty() {
            self.and("0");
        } else if indexed && let Some((table, anchor)) = artwork_search::semantic_anchor(&groups) {
            self.and(format!(
                "i.rowid IN (SELECT rowid FROM {table} WHERE {table} MATCH ?)"
            ));
            self.bind(anchor);
        }
        for group in &groups {
            let any = vec!["instr(i.search_text,?)>0"; group.variants.len()].join(" OR ");
            self.and(format!("({any})"));
            self.values
                .extend(group.variants.iter().cloned().map(SqlValue::Text));
        }
        self.groups = groups;
    }
    fn rule(&mut self, rule: &Value, indexed: bool) -> Result<()> {
        let rule = project_commands::normalize_rule(rule)?;
        self.member("characters", rule["characterId"].as_str().unwrap());
        self.manual(rule["projectId"].as_str().unwrap());
        if rule["favoriteOnly"] == true {
            self.and("json_extract(g.facets,'$.favorite')=1");
        }
        self.search(rule["search"].as_str().unwrap(), indexed);
        let tags = rule["tags"].as_array().unwrap();
        if !tags.is_empty() {
            self.and(format!(
                "({})",
                tags.iter()
                    .map(|_| "g.id_key IN (SELECT id_key FROM artwork_gallery_facets WHERE facet_kind='tags' AND facet_value=?)")
                    .collect::<Vec<_>>()
                    .join(if rule["tagMatch"] == "any" {
                        " OR "
                    } else {
                        " AND "
                    })
            ));
            for tag in tags {
                self.bind(tag.as_str().unwrap());
            }
        }
        Ok(())
    }
}
fn filter(c: &Context, query: &Value) -> Result<Filter> {
    if !query.is_object() {
        return Err(invalid("Gallery query must be an object"));
    }
    let mut f = Filter::default();
    let text = |key: &str| -> Result<&str> {
        query
            .get(key)
            .map(|v| {
                v.as_str()
                    .filter(|s| s.len() <= 16000)
                    .ok_or_else(|| invalid("Invalid gallery condition"))
            })
            .unwrap_or(Ok(""))
    };
    f.member("characters", text("characterId")?);
    f.member("tags", text("tag")?);
    let search = text("search")?.trim();
    let semantic = query
        .get("semantic")
        .map(Value::as_bool)
        .unwrap_or(Some(false))
        .ok_or_else(|| invalid("Invalid gallery semantic flag"))?;
    let mut search_ready = None;
    let is_indexed = |cache: &mut Option<bool>| -> Result<bool> {
        if let Some(value) = *cache {
            return Ok(value);
        }
        let value = artwork_search::ready(c)?;
        *cache = Some(value);
        Ok(value)
    };
    if !search.is_empty() {
        let indexed = is_indexed(&mut search_ready)?;
        if semantic {
            f.semantic_search(search, indexed);
        } else {
            f.search(search, indexed);
        }
    }
    if query["favoriteOnly"] == true {
        f.and("json_extract(g.facets,'$.favorite')=1");
    }
    let project = text("projectId")?;
    if !project.is_empty() {
        match records::project_header(c, project)? {
            Some(p) if p.smart => {
                let record = records::project(c, project)?;
                let indexed = is_indexed(&mut search_ready)?;
                if record.is_none_or(|p| f.rule(&p["body"]["smartRule"], indexed).is_err()) {
                    f.and("0");
                }
            }
            Some(_) => f.manual(project),
            None => f.and("0"),
        }
    }
    if let Some(rule) = query.get("rule") {
        let indexed = is_indexed(&mut search_ready)?;
        f.rule(rule, indexed)?;
    }
    for field in FIELDS {
        let selected = query["generation"][field].as_str().unwrap_or("");
        if selected == "missing" {
            f.member("generation_missing", field);
        } else if let Some(value) = selected.strip_prefix("v:") {
            f.member(&format!("generation.{field}"), value);
        } else if !selected.is_empty() {
            return Err(invalid("Invalid generation condition"));
        }
    }
    Ok(f)
}
fn project_version(c: &Context) -> Result<String> {
    let mut stmt =
        c.db.prepare_cached("SELECT id_key,revision FROM projects ORDER BY id_key")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(canonical::digest(serde_json::to_vec(&rows)?))
}
fn count(c: &Context, f: &Filter) -> Result<i64> {
    // No dirty rows are visible here: refresh_chunk updates both read
    // indexes and the unique facet memberships in the same transaction.
    // Count the whole gallery or a single bucket without per-ID lookups.
    if f.clauses.is_empty() {
        return Ok(c.db.query_row("SELECT count(*) FROM artwork_gallery_index", [], |r| r.get(0))?);
    }
    let source = if f.facets == 1 && f.clauses.len() == 1 {
        "artwork_gallery_facets m0".to_owned()
    } else {
        f.source()
    };
    Ok(c.db.query_row(
        &format!("SELECT count(*) FROM {source} WHERE {}", f.sql()),
        params_from_iter(&f.values),
        |r| r.get(0),
    )?)
}
struct GalleryItem {
    record: Value,
    time: f64,
    key: String,
}
impl GalleryItem {
    fn position(&self) -> (f64, String) {
        (self.time, self.key.clone())
    }
}

fn items(c: &Context, f: &Filter, limit: i64) -> Result<Vec<GalleryItem>> {
    let order = f.order();
    let sql = format!(
        "SELECT a.id_json,{},a.revision,a.deleted_at,g.time,g.id_key
         FROM {} JOIN artworks a USING(id_key) WHERE {}
         ORDER BY {order}.time DESC,{order}.id_key LIMIT {limit}",
        records::GALLERY_BODY, f.source(), f.sql()
    );
    let mut stmt = c.db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(&f.values))?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        items.push(GalleryItem {
            record: records::decode_artwork(row)?,
            time: row.get(4)?,
            key: row.get(5)?,
        });
    }
    Ok(items)
}

struct RankedWindow {
    page: Vec<GalleryItem>,
    next_offset: Option<usize>,
    position: Option<(f64, String)>,
}

fn ranked_items(c: &Context, f: &Filter, offset: usize, limit: usize) -> Result<RankedWindow> {
    let mut stmt = c.db.prepare(&format!(
        "SELECT g.time,g.id_key,i.search_text,CAST(coalesce(nullif(json_extract(i.summary,'$.title'),''),
            nullif(json_extract(i.summary,'$.sceneTitle'),''),json_extract(i.summary,'$.scene'),'') AS TEXT),
            json_extract(g.facets,'$.favorite') FROM {} WHERE {}
         ORDER BY {order}.time DESC,{order}.id_key LIMIT {RANK_WINDOW}",
        f.source(), f.sql(), order = f.order()
    ))?;
    let mut rows = stmt.query(params_from_iter(&f.values))?;
    let mut hits = Vec::new();
    let mut newest = None;
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let time: f64 = row.get(0)?;
        let title = text_column(row, 3)?.to_lowercase();
        if let Some(score) = score_text(text_column(row, 2)?, Some(&title), &f.groups) {
            // Anchor recency to this snapshot, so successive pages rank identically.
            let age = *newest.get_or_insert(time) - time;
            let recency = 0.5 / (1.0 + age / (30.0 * 86_400_000.0));
            let favorite = if row.get::<_, bool>(4)? { 2.0 } else { 0.0 };
            hits.push((score + favorite + recency, time, row.get::<_, String>(1)?));
        }
    }
    if offset > 0 && offset >= hits.len() {
        return Err(invalid("Invalid gallery relevance offset"));
    }
    let consumed = (offset + limit).min(hits.len());
    let next_offset = (consumed < hits.len()).then_some(consumed);
    // Desktop clients also verify that every time/key cursor moves forward.
    // Advance that position in chronological order, independently of the displayed order.
    let position = hits[..consumed]
        .last()
        .map(|(_, time, key)| (*time, key.clone()));
    // Stable sort keeps the SQL time/key order for equal scores.
    hits.sort_by(|a, b| b.0.total_cmp(&a.0));
    let selected = hits
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, time, key)| (time, key))
        .collect();
    Ok(RankedWindow {
        page: load_ranked_page(c, selected)?,
        next_offset,
        position,
    })
}

fn load_ranked_page(c: &Context, selected: Vec<(f64, String)>) -> Result<Vec<GalleryItem>> {
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    c.check_cancel()?;
    let keys: Vec<_> = selected.iter().map(|(_, key)| key).collect();
    let keys_json = serde_json::to_string(&keys)?;
    let mut lookup = c.db.prepare_cached(&format!(
        "SELECT id_json,{},revision,deleted_at,id_key FROM artworks
         WHERE id_key IN (SELECT value FROM json_each(?1))",
        records::GALLERY_BODY
    ))?;
    let mut rows = lookup.query([keys_json])?;
    let mut by_key = HashMap::with_capacity(selected.len());
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let key: String = row.get(4)?;
        by_key.insert(key, records::decode_artwork(row)?);
    }
    let mut page = Vec::with_capacity(selected.len());
    for (time, key) in selected {
        c.check_cancel()?;
        let record = by_key
            .remove(&key)
            .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        page.push(GalleryItem { record, time, key });
    }
    Ok(page)
}

pub(super) fn read(c: &Context, command: &Value) -> Result<Value> {
    let limit = command["limit"].as_i64().unwrap_or(24);
    if !(1..=200).contains(&limit) {
        return Err(invalid("Gallery limit must be 1–200"));
    }
    let relevance = match command["query"].get("sort") {
        None => false,
        Some(v) if v == "newest" => false,
        Some(v) if v == "relevance" => true,
        _ => return Err(invalid("Invalid gallery sort")),
    };
    let revision = artwork_index::revision(c)?;
    let projects = project_version(c)?;
    let query = canonical::fingerprint(&command["query"]);
    let cursor = if let Some(cursor) = command.get("cursor").filter(|v| !v.is_null()) {
        if cursor["query"] != query {
            return Err(invalid("Gallery cursor belongs to a different query"));
        }
        if cursor["revision"] != revision || cursor["projects"] != projects {
            return Err(conflict(
                "GALLERY_CHANGED",
                "作品库在翻页期间发生变更，请重新读取",
            ));
        }
        let time = cursor["time"]
            .as_f64()
            .filter(|t| t.is_finite())
            .ok_or_else(|| invalid("Invalid gallery cursor"))?;
        let key = string(cursor, "key")?;
        Some((time, key.to_owned()))
    } else {
        None
    };
    let mut f = filter(c, &command["query"])?;
    let cache_key = (revision, projects.clone(), query.clone());
    let cached = c
        .gallery_page_count
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&cache_key)
        .copied();
    let total = match cached {
        Some(total) => total,
        None => {
            let total = count(c, &f)?;
            c.gallery_page_count
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .put(cache_key, total);
            total
        }
    };
    let mut after = cursor;
    let mut page = Vec::new();
    let mut next_offset = None;
    let mut read_by_time = true;
    if relevance && !f.groups.is_empty() {
        // Existing time/key cursors continue by time. Only a cursor issued for
        // the ranked window carries an offset; beyond that window time resumes.
        let offset = command["cursor"]
            .get("offset")
            .map(|v| {
                v.as_u64()
                    .filter(|&n| n > 0 && n < RANK_WINDOW as u64)
                    .ok_or_else(|| invalid("Invalid gallery relevance offset"))
            })
            .transpose()?;
        if after.is_none() || offset.is_some() {
            let window = ranked_items(c, &f, offset.unwrap_or(0) as usize, limit as usize)?;
            page = window.page;
            after = window.position;
            next_offset = window.next_offset;
            read_by_time = next_offset.is_none() && total > RANK_WINDOW as i64;
        }
    }
    let position = if read_by_time {
        if let Some((time, key)) = &after {
            // Seek to the timestamp. For ties only keys strictly after
            // the cursor remain in ascending order.
            let order = f.order();
            f.and(format!("({order}.time<=? AND ({order}.time<? OR {order}.id_key>?))"));
            f.values.extend([
                SqlValue::Real(*time),
                SqlValue::Real(*time),
                SqlValue::Text(key.clone()),
            ]);
        }
        let remaining = limit as usize - page.len();
        let mut recent = items(c, &f, remaining as i64 + 1)?;
        let more = recent.len() > remaining;
        recent.truncate(remaining);
        let last = recent.last().map(GalleryItem::position).or(after);
        page.extend(recent);
        last.filter(|_| more)
    } else {
        after.filter(|_| next_offset.is_some())
    };
    let next = position.map(|(time, key)| {
        let mut cursor =
            json!({"time":time,"key":key,"revision":revision,"projects":projects,"query":query});
        if let Some(offset) = next_offset {
            cursor["offset"] = offset.into();
        }
        cursor
    });
    let mut value = json!({"items":null,"total":total,"nextCursor":next,"revision":revision,"projectsVersion":projects});
    value["items"] = Value::Array(page.into_iter().map(|item| item.record).collect());
    Ok(value)
}
