use super::*;
use huiyu_core::search_semantics::{TermGroup, all_expanded_terms, expand_query, score_text};
use rusqlite::types::Value as SqlValue;
use std::sync::Arc;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PageRowData {
    kind: String,
    id: String,
    revision: i64,
    sort_order: i64,
    created_at: Option<String>,
    updated_at: Option<String>,
    title: String,
    character_id: String,
    category: String,
    rating: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum PageEntry {
    Row(PageRowData),
    Additional(Value),
}

impl PageEntry {
    fn into_value(self) -> serde_json::Result<Value> {
        match self {
            Self::Row(row) => serde_json::to_value(row),
            Self::Additional(value) => Ok(value),
        }
    }

    fn into_remote_item(self) -> Value {
        match self {
            Self::Row(row) => json!({
                "id": row.id,
                "kind": row.kind,
                "title": row.title,
                "characterId": row.character_id,
                "category": row.category,
                "rating": row.rating,
            }),
            Self::Additional(row) => json!({
                "id": row["id"],
                "kind": row["kind"],
                "title": row["title"],
                "characterId": row["characterId"],
                "category": row["category"],
                "rating": row["rating"],
            }),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    ok: bool,
    version: i64,
    character_version: i64,
    items: Vec<PageEntry>,
    total: i64,
    page: i64,
    page_size: i64,
    #[serde(serialize_with = "Value::serialize")]
    facets: Arc<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    expanded_terms: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub kind: String,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub character: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub rating: String,
    #[serde(default)]
    pub sort: String,
    #[serde(default)]
    pub created_from: String,
    #[serde(default)]
    pub created_to: String,
    #[serde(default)]
    pub semantic: bool,
    pub page: Option<i64>,
    pub page_size: Option<i64>,
}

const PAGE_COLUMNS: &str =
    "kind,id,revision,sort_order,created_at,updated_at,title,character_id,category,rating";

fn page_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<PageEntry> {
    Ok(PageEntry::Row(PageRowData {
        kind: r.get(0)?,
        id: r.get(1)?,
        revision: r.get(2)?,
        sort_order: r.get(3)?,
        created_at: r.get(4)?,
        updated_at: r.get(5)?,
        title: r.get(6)?,
        character_id: r.get(7)?,
        category: r.get(8)?,
        rating: r.get(9)?,
    }))
}

fn add_search(
    indexes_ready: bool,
    filter: &mut String,
    values: &mut Vec<SqlValue>,
    search: &str,
    semantic: Option<&[TermGroup]>,
) -> Result<bool> {
    let candidates = if let Some(groups) = semantic {
        if groups.is_empty() {
            filter.push_str(" AND 0");
        }
        for group in groups {
            let any = vec!["instr(search_text,?)>0"; group.variants.len()].join(" OR ");
            filter.push_str(&format!(" AND ({any})"));
            values.extend(group.variants.iter().cloned().map(SqlValue::Text));
        }
        super::indexes::semantic_candidates(groups)
    } else {
        // Literal punctuation stays part of the word, including for older UI clients.
        let terms: std::collections::BTreeSet<_> = search.split_whitespace().collect();
        if terms.len() > 32 {
            filter.push_str(
                " AND NOT EXISTS(SELECT 1 FROM json_each(?) t WHERE instr(search_text,t.value)=0)",
            );
            values.push(serde_json::to_string(&terms)?.into());
        } else {
            for term in &terms {
                filter.push_str(" AND instr(search_text,?)>0");
                values.push((*term).to_owned().into());
            }
        }
        terms
            .into_iter()
            .filter(|t| !t.contains('\0') && t.chars().nth(2).is_some())
            .max_by_key(|term| term.len())
            .and_then(super::indexes::literal_candidates)
    };
    // Read-only snapshots can predate the derived FTS table or its triggers.
    if let Some(candidates) = candidates
        && indexes_ready
    {
        filter.push_str(
            " AND rowid IN (SELECT rowid FROM catalog_search WHERE catalog_search MATCH ?)",
        );
        values.push(candidates.into());
        return Ok(true);
    }
    Ok(false)
}

#[derive(PartialOrd, Ord, PartialEq, Eq)]
enum PageRow {
    Additional(usize),
    Catalog(i64),
}

fn page_for_total(requested: i64, size: i64, total: i64) -> i64 {
    requested.min(1 + (total - 1).max(0) / size)
}

impl Catalog {
    pub fn remote_rating(&self, kind: &str, id: &str) -> Result<String> {
        Ok(self
            .connection
            .prepare_cached(
                "SELECT rating FROM content_records WHERE kind=?1 AND id=?2 AND deleted=0",
            )?
            .query_row([kind, id], |row| row.get(0))?)
    }
    pub fn remote_character_id(&self, character: &str) -> Result<String> {
        if character.is_empty() {
            return Ok(String::new());
        }
        // Fast path: exact primary-key lookup avoids scanning all characters.
        if let Some(exact) = self
            .connection
            .prepare_cached(
                "SELECT id FROM content_records WHERE kind='character' AND id=?1 AND deleted=0",
            )?
            .query_row([character], |row| row.get(0))
            .optional()?
        {
            return Ok(exact);
        }
        Ok(self
            .connection
            .prepare_cached(
                "SELECT id FROM content_records
                 WHERE kind='character' AND deleted=0 AND (id=?1 COLLATE NOCASE OR title=?1 COLLATE NOCASE)
                 ORDER BY (id=?1) DESC,id LIMIT 1",
            )?
            .query_row([character], |row| row.get(0))
            .optional()?
            .unwrap_or_else(|| character.to_owned()))
    }

    pub fn cast_character_alias_id(&self, character: &str) -> Result<Option<String>> {
        let index = alias_cache::index(self)?;
        let ids = index.ids(character);
        if ids.len() > 1 {
            return Err(ApiError::new(
                422,
                "CAST_CHARACTER_AMBIGUOUS",
                format!(
                    "角色别名 {character} 对应多名角色，请使用角色 ID：{}",
                    ids.join("、")
                ),
            ));
        }
        Ok(ids.first().cloned())
    }

    pub fn remote_lookup(
        &self,
        query: &Query,
        cache: &FacetCache,
        additional: &[Value],
    ) -> Result<Value> {
        let result = self.query_page(query, Some(cache), additional, 500)?;
        let next_page = (result.page * result.page_size < result.total).then_some(result.page + 1);
        let mut items: Vec<_> = result
            .items
            .into_iter()
            .map(PageEntry::into_remote_item)
            .collect();
        if query.kind == "outfit" && !items.is_empty() {
            // Scope labels to this page. All variants retain their own drawable catalog ID.
            let ids: std::collections::BTreeSet<_> = items
                .iter()
                .filter_map(|item| item["characterId"].as_str())
                .collect();
            let mut statement = self.connection.prepare_cached(
                "SELECT id,title FROM content_records
                WHERE kind='character' AND deleted=0 AND id IN (SELECT value FROM json_each(?1))",
            )?;
            let names = statement
                .query_map([serde_json::to_string(&ids)?], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
            for item in &mut items {
                let id = item["characterId"].as_str().unwrap_or_default();
                let character = names.get(id).map(String::as_str).unwrap_or(id);
                let title = item["title"].as_str().unwrap_or_default();
                let display = if character.is_empty()
                    || item["id"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("studio/"))
                {
                    title.to_owned()
                } else {
                    format!("{character} · {title}")
                };
                item["displayTitle"] = json!(display);
            }
        }
        let mut response = json!({"items":items,"total":result.total,"page":result.page,"pageSize":result.page_size,
            "nextPage":next_page,"ratings":result.facets["ratings"]});
        if !result.expanded_terms.is_empty() {
            response["expandedTerms"] = result.expanded_terms.into();
        }
        Ok(response)
    }

    pub fn query(&self, query: &Query) -> Result<Value> {
        let Page {
            ok,
            version,
            character_version,
            items,
            total,
            page,
            page_size,
            facets,
            expanded_terms,
        } = self.query_cached(query, None)?;
        let mut value = json!({"ok":ok,"version":version,"characterVersion":character_version,"items":null,"total":total,"page":page,"pageSize":page_size,"facets":null});
        value["items"] = Value::Array(
            items
                .into_iter()
                .map(PageEntry::into_value)
                .collect::<serde_json::Result<Vec<_>>>()?,
        );
        value["facets"] = Arc::unwrap_or_clone(facets);
        if !expanded_terms.is_empty() {
            value["expandedTerms"] = expanded_terms.into();
        }
        Ok(value)
    }
    pub fn query_cached(&self, query: &Query, cache: Option<&FacetCache>) -> Result<Page> {
        self.query_page(query, cache, &[], 100)
    }

    fn query_page(
        &self,
        query: &Query,
        cache: Option<&FacetCache>,
        additional: &[Value],
        max_page_size: i64,
    ) -> Result<Page> {
        let transaction = self.connection.unchecked_transaction()?;
        let date = |text: &str| -> Result<Option<chrono::DateTime<chrono::FixedOffset>>> {
            if text.is_empty() {
                Ok(None)
            } else {
                chrono::DateTime::parse_from_rfc3339(text)
                    .map(Some)
                    .map_err(|_| ApiError::invalid("创建时间筛选需要 RFC3339 日期时间"))
            }
        };
        if date(&query.created_from)?
            .zip(date(&query.created_to)?)
            .is_some_and(|(from, to)| from >= to)
        {
            return Err(ApiError::invalid("创建时间范围的起点必须早于终点"));
        }
        if query.kind != "media" && !KINDS.contains(&query.kind.as_str()) {
            return Err(ApiError::invalid("记录类型无效"));
        }
        let page = query.page.unwrap_or(1).max(1);
        let size = query.page_size.unwrap_or(24).clamp(1, max_page_size);
        let search = query.search.trim().to_lowercase();
        let groups = (query.semantic && !search.is_empty()).then(|| expand_query(&search, true));
        let additional = if groups.as_ref().is_some_and(Vec::is_empty) {
            &[]
        } else {
            additional
        };
        let order = match query.sort.as_str() {
            "title" => "title COLLATE NOCASE,sort_order,id",
            "relevance" if !search.is_empty() && groups.is_none() => {
                "CASE WHEN lower(title)=? THEN 0 WHEN instr(lower(title),?)=1 THEN 1 WHEN instr(lower(title),?)>0 THEN 2 ELSE 3 END,sort_order,id"
            }
            "relevance" => "sort_order,id",
            // DESC already puts NULL last; a leading IS NULL expression
            // prevents catalog_newest from supplying the date order.
            "newest" => "created_at DESC,sort_order,id",
            "updated" => "updated_at DESC,sort_order,id",
            "id" => "id",
            "" | "order" => "sort_order,id",
            _ => return Err(ApiError::invalid("排序方式无效")),
        };
        let (first_kind, second_kind) = if query.kind == "media" {
            ("scene", "blueprint")
        } else {
            (query.kind.as_str(), query.kind.as_str())
        };
        // Select the cache generation before any other SELECT pins this snapshot.
        let cached = cache
            .map(|cache| cache.select(self, &query.kind))
            .transpose()?;
        let search_generation = cached.as_ref().map(|(generation, _, _)| generation.clone());
        let version = match &cached {
            Some((_, _, version)) => *version,
            None => self.version()?,
        };
        let can_use_search_index = cache.is_some()
            && search_generation.is_some()
            && !search.is_empty()
            && query.created_from.is_empty()
            && query.created_to.is_empty();
        let resolve_search_indexes = || -> Result<Option<Vec<Arc<facet_cache::SearchIndex>>>> {
            let (Some(cache), Some(generation)) = (cache, search_generation.as_ref()) else {
                return Ok(None);
            };
            let resolve_single = |single_kind: &str, single_gen: &facet_cache::Generation| -> Result<Option<Arc<facet_cache::SearchIndex>>> {
                if let Some(cached) = cache.search_index(single_gen, single_kind) {
                    return Ok(cached);
                }
                let built =
                    facet_cache::SearchIndex::build(&self.connection, single_kind, single_kind)?
                        .map(Arc::new);
                cache.publish_search_index(single_gen, single_kind, built.clone());
                Ok(built)
            };
            if query.kind == "media" {
                let scene_gen = generation.for_slot(0);
                let blueprint_gen = generation.for_slot(1);
                let (Some(scene_idx), Some(bp_idx)) = (
                    resolve_single("scene", &scene_gen)?,
                    resolve_single("blueprint", &blueprint_gen)?,
                ) else {
                    return Ok(None);
                };
                Ok(Some(vec![scene_idx, bp_idx]))
            } else {
                Ok(resolve_single(&query.kind, generation)?.map(|idx| vec![idx]))
            }
        };
        let indexed_semantic = if can_use_search_index
            && query.sort == "relevance"
            && groups.is_some()
        {
            resolve_search_indexes()?
        } else {
            None
        };
        // Omitted filters must not hide indexed predicates behind optional ORs.
        // Bind every supplied value; only the fixed SQL fragments are assembled.
        let (mut filter, mut values): (String, Vec<SqlValue>) = if query.kind == "media" {
            (
                "kind IN (?,?) AND deleted=0".into(),
                vec![first_kind.to_owned().into(), second_kind.to_owned().into()],
            )
        } else {
            // A single equality lets catalog_order satisfy pagination directly;
            // a duplicate-value IN still introduces a temporary sort in SQLite.
            (
                "kind=? AND deleted=0".into(),
                vec![query.kind.clone().into()],
            )
        };
        let mut narrowed = !search.is_empty();
        if narrowed && indexed_semantic.is_none() {
            let indexes_ready = self.is_indexes_ready()?;
            let used_fts = add_search(
                indexes_ready,
                &mut filter,
                &mut values,
                &search,
                groups.as_deref(),
            )?;
            if !used_fts
                && can_use_search_index
                && let Some(indexes) = resolve_search_indexes()?
            {
                let mut rowids = Vec::new();
                let mut all_narrowed = true;
                for index in &indexes {
                    let candidate_docs = match groups.as_deref() {
                        Some(groups) => index.candidates_for_groups(groups),
                        None => index.candidates_for_literal(&search),
                    };
                    let Some(doc_ids) = candidate_docs else {
                        all_narrowed = false;
                        break;
                    };
                    for idx in doc_ids {
                        let doc = &index.docs[idx as usize];
                        if (!query.character.is_empty()
                            && doc.character_id.as_ref() != query.character)
                            || (!query.category.is_empty()
                                && doc.category.as_ref() != query.category)
                            || (!query.rating.is_empty()
                                && doc.rating.as_ref() != query.rating)
                        {
                            continue;
                        }
                        rowids.push(doc.rowid);
                    }
                }
                if all_narrowed {
                    if rowids.is_empty() {
                        filter.push_str(" AND 0");
                    } else if rowids.len() <= 512 {
                        let placeholders = vec!["?"; rowids.len()].join(",");
                        filter.push_str(&format!(" AND rowid IN ({placeholders})"));
                        values.extend(rowids.into_iter().map(SqlValue::Integer));
                    }
                }
            }
        }
        for (predicate, value) in [
            ("character_id=?", query.character.as_str()),
            ("category=?", query.category.as_str()),
            ("rating=?", query.rating.as_str()),
            (
                "julianday(created_at)>=julianday(?)",
                query.created_from.as_str(),
            ),
            (
                "julianday(created_at)<julianday(?)",
                query.created_to.as_str(),
            ),
        ] {
            if !value.is_empty() {
                narrowed = true;
                filter.push_str(" AND ");
                filter.push_str(predicate);
                values.push(value.to_owned().into());
            }
        }
        // Facets and the unfiltered total share one scan and one revision.
        // Warm unfiltered pagination needs neither another count nor a full scan.
        let (publish_generation, (facets, unfiltered_total, counts)) = match cached {
            Some((_, Some(value), _)) => (None, value),
            Some((generation, None, _)) => {
                (Some(generation), self.facets(first_kind, second_kind)?)
            }
            None => (None, self.facets(first_kind, second_kind)?),
        };
        let (items, total, selected_page) = if let Some(groups) =
            groups.as_deref().filter(|_| query.sort == "relevance")
        {
            if let Some(indexes) = indexed_semantic.as_deref() {
                self.ranked_page_indexed(indexes, query, groups, additional, page, size)?
            } else {
                self.ranked_page(&filter, &values, groups, additional, page, size)?
            }
        } else {
            let indexed_count = if search.is_empty() && query.created_from.is_empty() && query.created_to.is_empty() {
                counts.count([&query.character,&query.category,&query.rating])
            } else { None };
            let cacheable_sql = !filter.contains("rowid IN (");
            let total: i64 = if let Some(total) = indexed_count {
                total
            } else if narrowed {
                let count_sql = format!("SELECT count(*) FROM content_records WHERE {filter}");
                if cacheable_sql {
                    self.connection
                        .prepare_cached(&count_sql)?
                        .query_row(rusqlite::params_from_iter(&values), |r| r.get(0))?
                } else {
                    self.connection.query_row(
                        &count_sql,
                        rusqlite::params_from_iter(&values),
                        |r| r.get(0),
                    )?
                }
            } else {
                unfiltered_total
            } + additional.len() as i64;
            let selected_page = page_for_total(page, size, total);
            let offset = (selected_page - 1) * size;
            let mut items: Vec<PageEntry> = additional
                .iter()
                .skip(offset as usize)
                .take(size as usize)
                .cloned()
                .map(PageEntry::Additional)
                .collect();
            let row_limit = size - items.len() as i64;
            let row_offset = (offset - additional.len() as i64).max(0);
            let branch_limit = row_offset.saturating_add(row_limit);
            let media_top_k = query.kind == "media"
                && !(query.sort == "relevance" && !search.is_empty())
                && row_limit > 0
                && branch_limit <= 1000
                && filter.starts_with("kind IN (?,?)");
            if media_top_k {
                // Split `kind IN ('scene','blueprint')` into two indexed single-kind
                // top-K branches so SQLite avoids full-table temp B-tree sorts across
                // thousands of blueprints and scenes.
                let rest = &filter["kind IN (?,?)".len()..];
                let mut branch_values = Vec::with_capacity(values.len() * 2 + 4);
                branch_values.push(first_kind.to_owned().into());
                branch_values.extend(values[2..].iter().cloned());
                branch_values.push(branch_limit.into());
                branch_values.push(second_kind.to_owned().into());
                branch_values.extend(values[2..].iter().cloned());
                branch_values.push(branch_limit.into());
                branch_values.push(row_limit.into());
                branch_values.push(row_offset.into());
                let page_sql = format!(
                    "SELECT * FROM (SELECT {PAGE_COLUMNS} FROM content_records WHERE kind=?{rest} ORDER BY {order} LIMIT ?) \
                     UNION ALL \
                     SELECT * FROM (SELECT {PAGE_COLUMNS} FROM content_records WHERE kind=?{rest} ORDER BY {order} LIMIT ?) \
                     ORDER BY {order} LIMIT ? OFFSET ?"
                );
                if cacheable_sql {
                    let mut statement = self.connection.prepare_cached(&page_sql)?;
                    let rows = statement.query_map(rusqlite::params_from_iter(&branch_values), page_item)?;
                    items.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
                } else {
                    let mut statement = self.connection.prepare(&page_sql)?;
                    let rows = statement.query_map(rusqlite::params_from_iter(&branch_values), page_item)?;
                    items.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
                }
            } else {
                let page_sql = format!("SELECT {PAGE_COLUMNS} FROM content_records WHERE {filter} ORDER BY {order} LIMIT ? OFFSET ?");
                if query.sort == "relevance" && !search.is_empty() {
                    values.extend((0..3).map(|_| search.clone().into()));
                }
                values.extend([row_limit.into(), row_offset.into()]);
                if cacheable_sql {
                    let mut statement = self.connection.prepare_cached(&page_sql)?;
                    let rows = statement.query_map(rusqlite::params_from_iter(&values), page_item)?;
                    items.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
                } else {
                    let mut statement = self.connection.prepare(&page_sql)?;
                    let rows = statement.query_map(rusqlite::params_from_iter(&values), page_item)?;
                    items.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
                }
            }
            (items, total, selected_page)
        };
        let value = Page {
            ok: true,
            version,
            character_version: self.kind_stamp("character")?,
            items,
            total,
            page: selected_page,
            page_size: size,
            facets,
            expanded_terms: groups
                .as_deref()
                .map(all_expanded_terms)
                .unwrap_or_default(),
        };
        transaction.commit()?;
        if let (Some(cache), Some(generation)) = (cache, publish_generation) {
            cache.publish(
                generation,
                &query.kind,
                (value.facets.clone(), unfiltered_total, counts),
            )?;
        }
        Ok(value)
    }

    fn is_indexes_ready(&self) -> Result<bool> {
        if self.indexes_ready.get() {
            return Ok(true);
        }
        let ready = super::indexes::ready(&self.connection)?;
        if ready {
            self.indexes_ready.set(true);
        }
        Ok(ready)
    }

    fn ranked_page_indexed(
        &self,
        indexes: &[Arc<facet_cache::SearchIndex>],
        query: &Query,
        groups: &[TermGroup],
        additional: &[Value],
        page: i64,
        size: i64,
    ) -> Result<(Vec<PageEntry>, i64, i64)> {
        use std::{cmp::Reverse, collections::BinaryHeap};
        let end = usize::try_from(page.saturating_mul(size)).unwrap_or(usize::MAX);
        let mut best = BinaryHeap::new();
        let mut total = 0;
        let mut consider = |score: f64, order: i64, id: &str, row: PageRow| {
            total += 1;
            let rank = (Reverse(score.to_bits()), order, id.to_owned(), row);
            if best.len() < end {
                best.push(rank);
            } else if let Some(mut worst) = best.peek_mut()
                && rank < *worst
            {
                *worst = rank;
            }
        };
        let mut eval_doc = |doc: &facet_cache::SearchDoc| {
            if (!query.character.is_empty() && doc.character_id.as_ref() != query.character)
                || (!query.category.is_empty() && doc.category.as_ref() != query.category)
                || (!query.rating.is_empty() && doc.rating.as_ref() != query.rating)
            {
                return;
            }
            if let Some(score) = score_text(&doc.search_text, Some(&doc.title_lower), groups) {
                consider(score, doc.sort_order, &doc.id, PageRow::Catalog(doc.rowid));
            }
        };
        for index in indexes {
            match index.candidates_for_groups(groups) {
                Some(candidates) => {
                    for idx in candidates {
                        eval_doc(&index.docs[idx as usize]);
                    }
                }
                None => {
                    for doc in &index.docs {
                        eval_doc(doc);
                    }
                }
            }
        }
        for (index, item) in additional.iter().enumerate() {
            let id = item["id"].as_str().unwrap_or_default();
            let title = item["title"].as_str().unwrap_or_default().to_lowercase();
            let text = [
                "id",
                "title",
                "characterId",
                "category",
                "rating",
                "terms",
                "searchText",
            ]
            .iter()
            .filter_map(|key| item[*key].as_str())
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
            consider(
                score_text(&text, Some(&title), groups).unwrap_or_default(),
                item["sortOrder"].as_i64().unwrap_or_default(),
                id,
                PageRow::Additional(index),
            );
        }
        let mut lookup = self.connection.prepare_cached(&format!(
            "SELECT {PAGE_COLUMNS} FROM content_records WHERE rowid=?"
        ))?;
        let selected_page = page_for_total(page, size, total);
        let offset = ((selected_page - 1) * size) as usize;
        let items = best
            .into_sorted_vec()
            .into_iter()
            .skip(offset)
            .take(size as usize)
            .map(|(_, _, _, row)| match row {
                PageRow::Additional(index) => Ok(PageEntry::Additional(additional[index].clone())),
                PageRow::Catalog(rowid) => Ok(lookup.query_row([rowid], page_item)?),
            })
            .collect::<Result<Vec<_>>>()?;
        Ok((items, total, selected_page))
    }

    fn ranked_page(
        &self,
        filter: &str,
        values: &[SqlValue],
        groups: &[TermGroup],
        additional: &[Value],
        page: i64,
        size: i64,
    ) -> Result<(Vec<PageEntry>, i64, i64)> {
        use std::{cmp::Reverse, collections::BinaryHeap};
        let end = usize::try_from(page.saturating_mul(size)).unwrap_or(usize::MAX);
        let mut best = BinaryHeap::new();
        let mut total = 0;
        let mut consider = |score: f64, order: i64, id: &str, row: PageRow| {
            // Count while scoring so the OR/AND filter only scans the catalog once.
            total += 1;
            // Scores are finite and nonnegative, so their IEEE bits have the
            // same order. The heap root is the worst retained hit.
            let rank = (Reverse(score.to_bits()), order, id.to_owned(), row);
            if best.len() < end {
                best.push(rank);
            } else if let Some(mut worst) = best.peek_mut()
                && rank < *worst
            {
                *worst = rank;
            }
        };
        let mut scan = self.connection.prepare(&format!(
            "SELECT rowid,sort_order,id,title,search_text FROM content_records WHERE {filter}"
        ))?;
        let mut rows = scan.query(rusqlite::params_from_iter(values))?;
        while let Some(row) = rows.next()? {
            let title = text_column(row, 3)?.to_lowercase();
            if let Some(score) = score_text(text_column(row, 4)?, Some(&title), groups) {
                consider(
                    score,
                    row.get(1)?,
                    text_column(row, 2)?,
                    PageRow::Catalog(row.get(0)?),
                );
            }
        }
        // The wardrobe provider already filters its rows, including terms it
        // does not project. Keep such hits even if only their provider saw the match.
        for (index, item) in additional.iter().enumerate() {
            let id = item["id"].as_str().unwrap_or_default();
            let title = item["title"].as_str().unwrap_or_default().to_lowercase();
            let text = [
                "id",
                "title",
                "characterId",
                "category",
                "rating",
                "terms",
                "searchText",
            ]
            .iter()
            .filter_map(|key| item[*key].as_str())
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
            consider(
                score_text(&text, Some(&title), groups).unwrap_or_default(),
                item["sortOrder"].as_i64().unwrap_or_default(),
                id,
                PageRow::Additional(index),
            );
        }
        // Only materialize the requested page, using indexed rowid lookups in
        // the same snapshot. No candidate cap can hide matches on later pages.
        let mut lookup = self.connection.prepare_cached(&format!(
            "SELECT {PAGE_COLUMNS} FROM content_records WHERE rowid=?"
        ))?;
        let selected_page = page_for_total(page, size, total);
        let offset = ((selected_page - 1) * size) as usize;
        let items = best
            .into_sorted_vec()
            .into_iter()
            .skip(offset)
            .take(size as usize)
            .map(|(_, _, _, row)| match row {
                PageRow::Additional(index) => Ok(PageEntry::Additional(additional[index].clone())),
                PageRow::Catalog(rowid) => Ok(lookup.query_row([rowid], page_item)?),
            })
            .collect::<Result<Vec<_>>>()?;
        Ok((items, total, selected_page))
    }

    fn facets(&self, first_kind: &str, second_kind: &str) -> Result<facet_cache::Facets> {
        let mut characters = std::collections::BTreeSet::new();
        let mut categories = std::collections::BTreeSet::new();
        let mut ratings = std::collections::BTreeSet::new();
        let mut total = 0;
        let mut counts = facet_cache::Filters::default();
        let mut accumulate = |mut rows: rusqlite::Rows<'_>| -> Result<()> {
            while let Some(row) = rows.next()? {
                let character = text_column(row, 0)?;
                let category = text_column(row, 1)?;
                let rating = text_column(row, 2)?;
                let count = row.get::<_, i64>(3)?;
                total += count;
                counts.add([character, category, rating], count);
                if !character.is_empty() && !characters.contains(character) {
                    characters.insert(character.to_owned());
                }
                if !category.is_empty() && !categories.contains(category) {
                    categories.insert(category.to_owned());
                }
                if !rating.is_empty() && !ratings.contains(rating) {
                    ratings.insert(rating.to_owned());
                }
            }
            Ok(())
        };
        if first_kind == second_kind {
            // Single equality lets SQLite stream GROUP BY directly from the
            // covering `catalog_browse` index with zero temporary B-tree.
            let mut facets = self.connection.prepare_cached(
                "SELECT character_id,category,rating,count(*) FROM content_records WHERE kind=?1 AND deleted=0 GROUP BY character_id,category,rating",
            )?;
            accumulate(facets.query([first_kind])?)?;
        } else {
            let mut facets = self.connection.prepare_cached(
                "SELECT character_id,category,rating,count(*) FROM content_records WHERE kind IN (?1,?2) AND deleted=0 GROUP BY character_id,category,rating",
            )?;
            accumulate(facets.query([first_kind, second_kind])?)?;
        }
        let mut value = json!({"characters":null,"categories":null,"ratings":null});
        value["characters"] = characters.into_iter().map(Value::String).collect();
        value["categories"] = categories.into_iter().map(Value::String).collect();
        value["ratings"] = ratings.into_iter().map(Value::String).collect();
        Ok((Arc::new(value), total, Arc::new(counts)))
    }
    pub fn history(&self, kind: &str, id: &str) -> Result<Value> {
        validation::key(kind, id)?;
        let mut statement = self.connection.prepare_cached("SELECT revision,at,batch,deleted FROM content_history WHERE kind=?1 AND id=?2 ORDER BY revision DESC LIMIT 100")?;
        let items = statement.query_map(params![kind,id], |r| Ok(json!({"revision":r.get::<_,i64>(0)?,"at":text_column(r,1)?,"batch":text_column(r,2)?,"removed":r.get::<_,bool>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut value = json!({"ok":true,"items":null});
        value["items"] = Value::Array(items);
        Ok(value)
    }
    pub fn historical(&self, kind: &str, id: &str, revision: i64) -> Result<Record> {
        validation::key(kind, id)?;
        codec::decode_history_revision(&self.connection, kind, id, revision)?
            .ok_or_else(|| ApiError::new(404, "CATALOG_HISTORY_NOT_FOUND", "历史修订不存在"))
    }
}
