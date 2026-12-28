use super::*;
use std::collections::HashSet;
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub kind: String,
    pub id: String,
    pub expected_revision: i64,
    pub data: Option<Value>,
    pub patch: Option<Value>,
    pub sort_order: Option<i64>,
    pub created_at: Option<String>,
    #[serde(default)]
    pub remove: bool,
}
pub(super) fn merge(value: &mut Value, patch: &Value) -> Result<()> {
    let fields = patch
        .as_object()
        .ok_or_else(|| ApiError::invalid("字段补丁必须是对象"))?;
    let target = value
        .as_object_mut()
        .ok_or_else(|| ApiError::invalid("此记录需要完整替换，不能使用字段补丁"))?;
    for (key, next) in fields {
        if next.is_object() && target.get(key).is_some_and(Value::is_object) {
            merge(target.get_mut(key).unwrap(), next)?;
        } else {
            target.insert(key.clone(), next.clone());
        }
    }
    Ok(())
}
fn fields<'a>(record: &'a Record, payload: &str) -> (&'a str, &'a str, &'a str, &'a str, String) {
    let value = &record.data;
    fn text(value: &Value) -> &str {
        value.as_str().unwrap_or("")
    }
    let title = match record.kind.as_str() {
        "character" => text(&value["popular"]["displayName"]),
        "outfit" => text(&value["outfit"]["name"]),
        "document" => record.id.as_str(),
        _ => text(&value["title"]),
    };
    let title = if title.is_empty() {
        value["profile"]["name"].as_str().unwrap_or(&record.id)
    } else {
        title
    };
    let character = match record.kind.as_str() {
        "character" => record.id.as_str(),
        "scene" => text(&value["char"]),
        _ => text(&value["characterId"]),
    };
    let category = if record.kind == "character" {
        text(&value["popular"]["franchise"])
    } else if record.kind == "outfit" {
        text(&value["outfit"]["category"])
    } else {
        text(&value["category"])
    };
    let rating =
        if value["adult"] == true || value["mature"] == true || value["outfit"]["adult"] == true {
            "R18"
        } else {
            value["rating"]
                .as_str()
                .or(value["sampleRating"].as_str())
                .unwrap_or("All")
        };
    let search = format!("{} {} {}", record.id, title, payload).to_lowercase();
    (title, character, category, rating, search)
}
pub(super) struct PreparedRecord<'a> {
    pub record: &'a Record,
    pub removed: bool,
    pub payload: String,
    pub title: &'a str,
    pub character: &'a str,
    pub category: &'a str,
    pub rating: &'a str,
    pub search: String,
    pub encoded_blob: Vec<u8>,
}

pub(super) fn prepare_record<'a>(record: &'a Record, removed: bool) -> Result<PreparedRecord<'a>> {
    let payload = serde_json::to_string(&record.data)?;
    let (title, character, category, rating, search) = fields(record, &payload);
    let search = if removed { String::new() } else { search };
    let encoded_blob = codec::encode_record_with_payload(record, &payload)?;
    Ok(PreparedRecord {
        record,
        removed,
        payload,
        title,
        character,
        category,
        rating,
        search,
        encoded_blob,
    })
}

pub(super) const UPSERT_RECORD_SQL: &str = "INSERT INTO content_records(kind,id,revision,sort_order,created_at,updated_at,payload,title,character_id,category,rating,search_text,deleted) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(kind,id) DO UPDATE SET revision=excluded.revision,sort_order=excluded.sort_order,created_at=excluded.created_at,updated_at=excluded.updated_at,payload=excluded.payload,title=excluded.title,character_id=excluded.character_id,category=excluded.category,rating=excluded.rating,search_text=excluded.search_text,deleted=excluded.deleted";

pub(super) fn put_prepared_with(
    statement: &mut rusqlite::CachedStatement<'_>,
    item: &PreparedRecord<'_>,
) -> Result<()> {
    statement.execute(params![
        item.record.kind,
        item.record.id,
        item.record.revision,
        item.record.sort_order,
        item.record.created_at,
        item.record.updated_at,
        item.payload,
        item.title,
        item.character,
        item.category,
        item.rating,
        item.search,
        item.removed
    ])?;
    Ok(())
}

pub(super) fn put(connection: &Connection, record: &Record, removed: bool) -> Result<()> {
    let payload = serde_json::to_string(&record.data)?;
    let (title, character, category, rating, search) = fields(record, &payload);
    // Retired rows are excluded by all active queries (`deleted=0`), so keep search_text empty.
    let search = if removed { "" } else { search.as_str() };
    connection.prepare_cached(UPSERT_RECORD_SQL)?.execute(params![record.kind,record.id,record.revision,record.sort_order,record.created_at,record.updated_at,payload,title,character,category,rating,search,removed])?;
    Ok(())
}
pub(super) fn history(
    connection: &Connection,
    record: &Record,
    removed: bool,
    batch: &str,
    at: &str,
) -> Result<()> {
    let mut statement = connection.prepare_cached("INSERT INTO content_history(batch,kind,id,revision,at,record,deleted) VALUES(?1,?2,?3,?4,?5,?6,?7)")?;
    let encoded = codec::encode_record_fast(record)?;
    statement.execute(params![
        batch,
        record.kind,
        record.id,
        record.revision,
        at,
        encoded,
        removed
    ])?;
    Ok(())
}
impl Catalog {
    pub fn apply(&mut self, changes: &[Change], preview: bool) -> Result<Value> {
        self.apply_with_seeds(changes, preview, &[], &[], &[])
    }
    pub(super) fn apply_with_seeds(
        &mut self,
        changes: &[Change],
        preview: bool,
        seeds: &[(Record, bool)],
        preserved: &[(Record, bool)],
        newer_records: &[(Record, bool)],
    ) -> Result<Value> {
        if (changes.is_empty() && seeds.is_empty()) || changes.len() > 10000 {
            return Err(ApiError::invalid("变更集不能为空且不能超过 10000 条"));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let dirty_seeds = super::provenance::dirty_seed_indices(&transaction, seeds)?;
        let seed_index = seeds
            .iter()
            .map(|(r, _)| ((r.kind.as_str(), r.id.as_str()), r))
            .collect::<std::collections::HashMap<_, _>>();
        let retired_seeds = seeds
            .iter()
            .filter(|(_, removed)| *removed)
            .map(|(record, _)| ((record.kind.as_str(), record.id.as_str()), record))
            .collect::<std::collections::HashMap<_, _>>();
        for change in changes {
            if change.kind == "document"
                && !validation::editable_document(&change.id)
                && !seed_index
                    .get(&(change.kind.as_str(), change.id.as_str()))
                    .is_some_and(|r| change.data.as_ref() == Some(&r.data))
            {
                return Err(ApiError::invalid("此系统记录只能通过专用维护流程更新"));
            }
        }
        let expanded = super::dependencies::expand(&transaction, changes)?;
        let original = if expanded.is_none() { changes } else { &[] };
        let changes = original.iter().chain(
            expanded
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(|change| change.as_ref()),
        );
        let preserved_keys: HashSet<_> = preserved
            .iter()
            .chain(newer_records)
            .map(|(record, _)| (record.kind.as_str(), record.id.as_str()))
            .collect();
        if let Some(change) = changes
            .clone()
            .find(|change| preserved_keys.contains(&(change.kind.as_str(), change.id.as_str())))
        {
            return Err(ApiError::new(
                409,
                "CATALOG_PRESERVED_LOCAL_DEPENDENCY",
                format!(
                    "关联变更会修改已保留的本地记录 {}:{}；导入未写入，请先合并关联内容",
                    change.kind, change.id
                ),
            ));
        }
        let batch = uuid::Uuid::new_v4().to_string();
        let at = now();
        let mut seen = HashSet::new();
        let mut result = Vec::new();
        let mut diffs = Vec::new();
        let mut retired_imports = Vec::new();
        let mut retired_ids: Option<HashSet<String>> = None;
        let mut pin_policy = validation::PinPolicy::default();
        let mut current_query = transaction.prepare_cached(&format!(
            "SELECT {COLUMNS},deleted FROM content_records WHERE kind=?1 AND id=?2"
        ))?;
        // The planning read and this write transaction are separate. Protect
        // preserved rows with the same optimistic concurrency boundary as edits.
        for (expected, expected_removed) in preserved.iter().chain(newer_records) {
            let current = current_query
                .query_row(params![expected.kind, expected.id], |row_| {
                    Ok((row(row_)?, row_.get::<_, bool>(7)?))
                })
                .optional()?;
            if !current.as_ref().is_some_and(|(record, removed)| {
                record.revision == expected.revision
                    && record.data == expected.data
                    && record.sort_order == expected.sort_order
                    && record.created_at == expected.created_at
                    && record.updated_at == expected.updated_at
                    && removed == expected_removed
            }) {
                return Err(ApiError::new(
                    409,
                    "CATALOG_CONFLICT",
                    format!(
                        "已保留的本地记录 {}:{} 在导入前已变化；请重新预览",
                        expected.kind, expected.id
                    ),
                ));
            }
        }
        for change in changes.clone() {
            validation::key(&change.kind, &change.id)?;
            if !seen.insert((&change.kind, &change.id)) {
                return Err(ApiError::invalid("变更集中有重复记录"));
            }
            let current = current_query
                .query_row(params![change.kind, change.id], |r| {
                    Ok((row(r)?, r.get::<_, bool>(7)?))
                })
                .optional()?;
            if current.as_ref().map_or(0, |(r, _)| r.revision) != change.expected_revision
                || current.as_ref().is_some_and(|(_, removed)| *removed)
            {
                return Err(ApiError::new(
                    409,
                    "CATALOG_CONFLICT",
                    format!(
                        "记录 {}:{} 已改变或下架（读取修订 {}，当前 {}）；草稿已保留，请比较当前记录后合并",
                        change.kind,
                        change.id,
                        change.expected_revision,
                        current.as_ref().map_or(0, |(r, _)| r.revision)
                    ),
                ));
            }
            let imported_retirement = change.remove
                && current.is_none()
                && change.expected_revision == 0
                && change.patch.is_none()
                && retired_seeds
                    .get(&(change.kind.as_str(), change.id.as_str()))
                    .is_some_and(|record| {
                        change.data.as_ref() == Some(&record.data)
                            && change.sort_order == Some(record.sort_order)
                            && (record.data.is_object() || record.data.is_array())
                    });
            if change.remove
                && (change.kind == "document" || current.is_none() && !imported_retirement)
            {
                return Err(ApiError::invalid("不能删除不存在的记录或系统文档"));
            }
            if change.patch.is_some() && change.data.is_some() {
                return Err(ApiError::invalid("不能同时提交完整内容和字段补丁"));
            }
            let mut patched = if change.patch.is_some() {
                current.as_ref().map(|(r, _)| r.data.clone())
            } else {
                None
            };
            if let Some(patch) = &change.patch {
                merge(
                    patched
                        .as_mut()
                        .ok_or_else(|| ApiError::invalid("字段补丁只能用于已有记录"))?,
                    patch,
                )?;
            }
            let value = change
                .data
                .as_ref()
                .or(patched.as_ref())
                .or_else(|| current.as_ref().map(|(record, _)| &record.data))
                .ok_or_else(|| ApiError::invalid("新记录缺少内容"))?;
            if let Some((before, _)) = &current
                && before.data.get("generatedRecipe").is_some()
                && before.data.get("generatedRecipe") != value.get("generatedRecipe")
            {
                return Err(ApiError::invalid("生成来源配方不能在普通编辑中改写"));
            }
            if !change.remove
                && !(change.kind == "document"
                    && !validation::editable_document(&change.id))
            {
                validation::data(&change.kind, &change.id, value)?;
            }
            if change.kind == "document" && change.id == "prompt-pinned-scenes" {
                let policy: Value = serde_json::from_slice(&std::fs::read(
                    self.options.source.join("data/prompt-pinned-scenes.json"),
                )?)?;
                if value != &policy {
                    return Err(ApiError::invalid(
                        "定稿基线必须与已验证的 pin-capture 基线一致",
                    ));
                }
            }
            if let Some((before, _)) = &current {
                validation::pins(
                    &transaction,
                    &self.options.source,
                    &mut pin_policy,
                    before,
                    (!change.remove).then_some(value),
                )?;
            }
            if change.kind == "scene" && current.is_none() && !change.remove {
                if retired_ids.is_none() {
                    let retired: String = transaction.query_row("SELECT payload FROM content_records WHERE kind='document' AND id='retired-scenes'",[],|r|r.get(0))?;
                    let mut retired: Value = serde_json::from_str(&retired)?;
                    retired_ids = Some(
                        retired
                            .get_mut("records")
                            .and_then(Value::as_array_mut)
                            .into_iter()
                            .flatten()
                            .filter_map(|row| match row.get_mut("id") {
                                Some(Value::String(id)) => Some(std::mem::take(id)),
                                _ => None,
                            })
                            .collect(),
                    );
                }
                if retired_ids.as_ref().unwrap().contains(&change.id) {
                    return Err(ApiError::invalid("已退役的场景 ID 不能复用"));
                }
            }
            let order = match change.sort_order {
                Some(order) => order,
                None => match &current {
                    Some((r, _)) => r.sort_order,
                    // Both deleted states participate, with one catalog_order
                    // index endpoint per state instead of scanning the kind.
                    None => transaction
                        .prepare_cached(
                            "SELECT COALESCE(MAX(sort_order),-1)+1 FROM (
                                SELECT MAX(sort_order) AS sort_order FROM content_records WHERE kind=?1 AND deleted=0
                                UNION ALL
                                SELECT MAX(sort_order) AS sort_order FROM content_records WHERE kind=?1 AND deleted=1
                            )",
                        )?
                        .query_row([&change.kind], |r| r.get(0))?,
                },
            };
            let imported = seed_index.get(&(change.kind.as_str(), change.id.as_str()));
            let created_at = if let Some(date) = &change.created_at {
                let date = chrono::DateTime::parse_from_rfc3339(date)
                    .map_err(|_| ApiError::invalid("createdAt 需要有来源的 RFC3339 日期时间"))?;
                if let Some(old) = current.as_ref().and_then(|(r, _)| r.created_at.as_ref()) {
                    if chrono::DateTime::parse_from_rfc3339(old).ok() != Some(date) {
                        return Err(ApiError::invalid(
                            "已有创建时间不能重写；createdAt 只补录未知时间",
                        ));
                    }
                    Some(old.clone())
                } else {
                    Some(date.with_timezone(&chrono::Utc).to_rfc3339())
                }
            } else {
                current.as_ref().map_or_else(
                    || imported.map_or_else(|| Some(at.clone()), |r| r.created_at.clone()),
                    |(r, _)| r.created_at.clone(),
                )
            };
            if !change.remove
                && current.as_ref().is_some_and(|(record, _)| {
                    record.data == *value
                        && record.sort_order == order
                        && record.created_at == created_at
                })
            {
                continue;
            }
            let record = Record {
                kind: change.kind.clone(),
                id: change.id.clone(),
                revision: change.expected_revision + 1,
                sort_order: order,
                created_at,
                updated_at: if current.is_none() {
                    imported.map_or_else(|| Some(at.clone()), |r| r.updated_at.clone())
                } else {
                    Some(at.clone())
                },
                data: change
                    .data
                    .clone()
                    .or(patched)
                    .or_else(|| current.as_ref().map(|(record, _)| record.data.clone()))
                    .unwrap(),
            };
            put(&transaction, &record, change.remove)?;
            if record.kind == "document" && record.id == "retired-scenes" {
                // Later changes in this transaction must see the updated retirement list.
                retired_ids = None;
            }
            if record.kind == "document" && record.id == "prompt-pinned-scenes" {
                pin_policy.database_changed();
            }
            history(&transaction, &record, change.remove, &batch, &at)?;
            result.push(json!({"kind":record.kind,"id":record.id,"revision":record.revision,"removed":change.remove}));
            if imported_retirement {
                // A newly imported tombstone has no active before/after record.
                // Expose its real archived identity separately from edit diffs.
                retired_imports.push(record.into_value()?);
            } else {
                let mut diff =
                    json!({"kind":change.kind,"id":change.id,"before":null,"after":null});
                diff["before"] = current
                    .map(|(record, _)| record.into_value())
                    .transpose()?
                    .unwrap_or(Value::Null);
                if !change.remove {
                    diff["after"] = record.into_value()?;
                }
                diffs.push(diff);
            }
        }
        drop(current_query);
        validation::edit_relations(&transaction, !preview && !result.is_empty())?;
        let prompt_review =
            super::prompt_guard::review(&diffs, &transaction, &self.options.source)?;
        if changes.clone().any(|c| {
            c.kind == "document" && ["tags", "tag-dictionary-policy"].contains(&c.id.as_str())
        }) {
            let tags = super::dependencies::document(&transaction, "tags")?;
            let policy = super::dependencies::document(&transaction, "tag-dictionary-policy")?;
            crate::tags::validate_dictionary(
                tags.as_array()
                    .ok_or_else(|| ApiError::invalid("标签库无效"))?,
                &policy,
            )
            .map_err(|e| ApiError::invalid(e.message))?;
        }
        if changes
            .clone()
            .any(|c| c.kind == "document" && c.id == "curation")
        {
            let mut statement = transaction.prepare(
                "SELECT id FROM content_records WHERE kind='scene' AND deleted=0 ORDER BY sort_order,id",
            )?;
            let ids = statement
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let active = ids.iter().map(String::as_str).collect();
            let value = super::dependencies::document(&transaction, "curation")?;
            let signature = crate::maintenance::validation::curation(&value, &active)
                .map_err(|e| ApiError::invalid(e.message))?;
            for field in [
                "personaCoreSceneIds",
                "signatureSceneIds",
                "curatedSceneIds",
                "reviewSceneIds",
            ] {
                if value[field].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|id| id.as_str().is_none_or(|id| !active.contains(id)))
                }) {
                    return Err(ApiError::invalid("策展引用了不存在的场景"));
                }
            }
            let curated = value["curatedSceneIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<HashSet<_>>();
            if signature.iter().any(|id| !curated.contains(id)) {
                return Err(ApiError::invalid("招牌场景必须同时属于精选场景"));
            }
        }
        if !dirty_seeds.is_empty() {
            use rayon::prelude::*;
            let encoded_seeds: Vec<(&Record, bool, Vec<u8>)> = dirty_seeds
                .par_iter()
                .map(|&index| -> Result<(&Record, bool, Vec<u8>)> {
                    let (record, removed) = &seeds[index];
                    Ok((record, *removed, codec::encode_record_fast(record)?))
                })
                .collect::<Result<Vec<_>>>()?;
            let mut seed_stmt = transaction.prepare_cached(
                "INSERT INTO content_seed(kind,id,record,deleted) VALUES(?1,?2,?3,?4) ON CONFLICT(kind,id) DO UPDATE SET record=excluded.record,deleted=excluded.deleted",
            )?;
            for (record, removed, encoded) in encoded_seeds {
                seed_stmt.execute(params![record.kind, record.id, encoded, removed])?;
            }
        }
        if !result.is_empty() {
            transaction.execute(
                "UPDATE catalog_meta SET value=CAST(value AS INTEGER)+1 WHERE key='version'",
                [],
            )?;
        }
        let version: String = transaction.query_row(
            "SELECT value FROM catalog_meta WHERE key='version'",
            [],
            |r| r.get(0),
        )?;
        let preserved_local: Vec<_> = preserved
            .iter()
            .map(
                |(record, _)| json!({"kind":record.kind,"id":record.id,"revision":record.revision}),
            )
            .collect();
        let mut value = json!({"ok":true,"preview":preview,"batch":batch,"version":version.parse::<i64>().unwrap(),"items":null,"diffs":null,"retiredImports":null,"preservedLocal":null});
        value["items"] = Value::Array(result);
        value["diffs"] = Value::Array(diffs);
        value["retiredImports"] = Value::Array(retired_imports);
        value["preservedLocal"] = Value::Array(preserved_local);
        value["promptReview"] = prompt_review;
        pin_policy.check(&self.options.source)?;
        if preview {
            transaction.rollback()?;
        } else {
            transaction.commit()?;
        }
        Ok(value)
    }
}

#[cfg(test)]
mod blood_write_bench {
    use super::*;
    use std::path::PathBuf;
    use std::time::Instant;

    fn make_scene(id: &str, idx: u64) -> Value {
        json!({
            "id": id,
            "title": format!("绘遇实测场景_{idx}"),
            "story": "黄昏时分在樱花树下整理画板与笔记，微风吹动发梢。",
            "char": "nene",
            "category": "school",
            "rating": "All",
            "mature": false,
            "prompt": "1girl, solo, sunset, cherry blossoms, sketchbook",
            "negative": "lowres, bad anatomy",
            "animaCaption": "A quiet anime scene at dusk beneath cherry blossoms.",
            "recommendedSize": "832x1216",
            "legacyExtra": { "keep": 42, "origin": "blood-bench", "idx": idx }
        })
    }

    fn p50_us(samples: &mut [u128]) -> f64 {
        samples.sort_unstable();
        samples[samples.len() / 2] as f64 / 1000.0
    }

    #[test]
    #[ignore]
    fn rust_catalog_write_vs_blood_bench() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent().unwrap()
            .parent().unwrap()
            .parent().unwrap()
            .to_path_buf();

        // 1. Cross-language parity check on Blood-mutated 195 MiB catalog clone
        if let Ok(blood_db) = std::env::var("BLOOD_MUTATED_DB") {
            let mut cat = Catalog::open_existing(Options {
                source: repo_root.clone(),
                seed_source: None,
                database: PathBuf::from(&blood_db),
            })
            .expect("Rust open_existing on Blood-mutated DB");

            let rec = cat.get("scene", "sc99001").expect("Rust get Blood-written scene");
            assert_eq!(rec.revision, 32);
            assert_eq!(rec.data["title"], "绘遇补丁场景_30");
            assert_eq!(rec.data["legacyExtra"]["keep"], 42);
            assert_eq!(rec.data["legacyExtra"]["step"], 30);

            let hist = cat.history("scene", "sc99001").expect("Rust history on Blood rows");
            let hist_items = hist["items"].as_array().unwrap();
            assert_eq!(hist_items.len(), 32);

            let rev1 = cat
                .historical("scene", "sc99001", 1)
                .expect("Rust decode Blood HYZ1 blob rev 1");
            assert_eq!(rev1.revision, 1);
            assert_eq!(rev1.data["title"], "绘遇实测场景_1");
            assert_eq!(rev1.data["legacyExtra"]["keep"], 42);

            let deleted_res = cat.get("scene", "sc99022");
            assert!(deleted_res.is_err(), "soft-deleted sc99022 must be hidden");

            let fts_page = cat
                .query(&Query {
                    kind: "scene".into(),
                    search: "绘遇补丁场景_30".into(),
                    character: String::new(),
                    category: String::new(),
                    rating: String::new(),
                    sort: String::new(),
                    created_from: String::new(),
                    created_to: String::new(),
                    semantic: false,
                    page: Some(1),
                    page_size: Some(10),
                })
                .expect("Rust FTS5 query on Blood-written scene");
            assert_eq!(fts_page["total"], 1);
            assert_eq!(fts_page["items"][0]["id"], "sc99001");

            validation::relations(&cat.connection).expect("Rust relation check on Blood DB");
            let ver = cat.version().unwrap();
            println!(
                "CROSS_LANG_OK blood_db_version={ver} rev1_hyz1=ok fts_hit=1 relations=ok"
            );
            // Also verify Rust can write on top of Blood's revision 32 seamlessly
            let rust_on_blood = cat
                .apply(
                    &[Change {
                        kind: "scene".into(),
                        id: "sc99001".into(),
                        expected_revision: 32,
                        data: None,
                        patch: Some(json!({"title": "跨语言接力场景_33"})),
                        sort_order: None,
                        created_at: None,
                        remove: false,
                    }],
                    false,
                )
                .expect("Rust write on top of Blood rev 32");
            assert_eq!(rust_on_blood["items"][0]["revision"], 33);
        }

        // 2. 1:1 Rust write benchmark on identical cloned 195 MiB catalog
        let rust_db = std::env::var("RUST_CLONE_DB").expect("set RUST_CLONE_DB");
        let mut cat = Catalog::open_existing(Options {
            source: repo_root,
            seed_source: None,
            database: PathBuf::from(&rust_db),
        })
        .expect("Rust open_existing on clone");

        // Warmup
        cat.apply(
            &[Change {
                kind: "scene".into(),
                id: "sc98999".into(),
                expected_revision: 0,
                data: Some(make_scene("sc98999", 0)),
                patch: None,
                sort_order: None,
                created_at: None,
                remove: false,
            }],
            true,
        )
        .unwrap();

        let mut prev_samples = Vec::with_capacity(31);
        for i in 0u64..31 {
            let ch = Change {
                kind: "scene".into(),
                id: "sc99000".into(),
                expected_revision: 0,
                data: Some(make_scene("sc99000", i)),
                patch: None,
                sort_order: None,
                created_at: None,
                remove: false,
            };
            let t0 = Instant::now();
            let r = cat.apply(&[ch], true).unwrap();
            prev_samples.push(t0.elapsed().as_nanos());
            assert_eq!(r["items"].as_array().unwrap().len(), 1);
        }

        let mut create_samples = Vec::with_capacity(31);
        for i in 0u64..31 {
            let sid = format!("sc{}", 99001 + i);
            let ch = Change {
                kind: "scene".into(),
                id: sid.clone(),
                expected_revision: 0,
                data: Some(make_scene(&sid, i + 1)),
                patch: None,
                sort_order: None,
                created_at: None,
                remove: false,
            };
            let t0 = Instant::now();
            let r = cat.apply(&[ch], false).unwrap();
            create_samples.push(t0.elapsed().as_nanos());
            assert_eq!(r["items"].as_array().unwrap().len(), 1);
        }

        let mut patch_samples = Vec::with_capacity(31);
        for i in 0u64..31 {
            let ch = Change {
                kind: "scene".into(),
                id: "sc99001".into(),
                expected_revision: (i + 1) as i64,
                data: None,
                patch: Some(json!({"title": format!("绘遇补丁场景_{i}"), "legacyExtra": {"step": i}})),
                sort_order: None,
                created_at: None,
                remove: false,
            };
            let t0 = Instant::now();
            let r = cat.apply(&[ch], false).unwrap();
            patch_samples.push(t0.elapsed().as_nanos());
            assert_eq!(r["items"][0]["revision"], (i + 2) as i64);
        }

        let mut batch_samples = Vec::with_capacity(10);
        for b in 0u64..10 {
            let changes: Vec<Change> = (0u64..10)
                .map(|j| {
                    let num = 99100 + b * 10 + j;
                    let sid = format!("sc{num}");
                    Change {
                        kind: "scene".into(),
                        id: sid.clone(),
                        expected_revision: 0,
                        data: Some(make_scene(&sid, num)),
                        patch: None,
                        sort_order: None,
                        created_at: None,
                        remove: false,
                    }
                })
                .collect();
            let t0 = Instant::now();
            let r = cat.apply(&changes, false).unwrap();
            batch_samples.push(t0.elapsed().as_nanos());
            assert_eq!(r["items"].as_array().unwrap().len(), 10);
        }

        let mut del_samples = Vec::with_capacity(10);
        for d in 0u64..10 {
            let sid = format!("sc{}", 99022 + d);
            let ch = Change {
                kind: "scene".into(),
                id: sid,
                expected_revision: 1,
                data: None,
                patch: None,
                sort_order: None,
                created_at: None,
                remove: true,
            };
            let t0 = Instant::now();
            let r = cat.apply(&[ch], false).unwrap();
            del_samples.push(t0.elapsed().as_nanos());
            assert_eq!(r["items"][0]["removed"], true);
        }

        println!(
            "RUST_WRITE_BENCH preview_p50_us={:.1} create_p50_us={:.1} patch_p50_us={:.1} batch10_p50_us={:.1} delete_p50_us={:.1}",
            p50_us(&mut prev_samples),
            p50_us(&mut create_samples),
            p50_us(&mut patch_samples),
            p50_us(&mut batch_samples),
            p50_us(&mut del_samples),
        );
    }
}
