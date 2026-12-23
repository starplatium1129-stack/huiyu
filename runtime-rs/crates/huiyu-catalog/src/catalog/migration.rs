use super::*;
use std::collections::{BTreeMap, HashSet};
fn read(root: &Path, file: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(
        root.join("data").join(file),
    )?)?)
}
fn legacy_rows(root: &Path, folder: &str, field: &str) -> Result<Vec<Value>> {
    let manifest = read(root, &format!("{folder}/manifest.json"))?;
    let files = manifest["files"]
        .as_array()
        .ok_or_else(|| ApiError::invalid("旧分片清单无效"))?;
    let mut result = Vec::new();
    for entry in files {
        let name = entry["file"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("旧分片文件无效"))?;
        if name.contains(['/', '\\']) || name.starts_with('.') {
            return Err(ApiError::invalid("旧分片路径无效"));
        }
        let mut value = read(root, &format!("{folder}/{name}"))?;
        result.append(
            value
                .get_mut(field)
                .and_then(Value::as_array_mut)
                .ok_or_else(|| ApiError::invalid("旧分片内容无效"))?,
        );
    }
    Ok(result)
}
fn record(kind: &str, id: String, data: Value, order: usize) -> Record {
    Record {
        kind: kind.into(),
        id,
        revision: 1,
        sort_order: order as i64,
        created_at: None,
        updated_at: None,
        data,
    }
}
pub(super) fn legacy(root: &Path) -> Result<Vec<Record>> {
    let Value::Array(profiles) = read(root, "characters.json")? else {
        return Err(ApiError::invalid("人物档案无效"));
    };
    let mut characters = BTreeMap::<String, Value>::new();
    let mut order = Vec::new();
    for profile in profiles {
        let id = profile["id"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("人物 ID 无效"))?
            .to_owned();
        let mut data = json!({"id":id,"profile":null});
        data["profile"] = profile;
        if characters.insert(id.clone(), data).is_some() {
            return Err(ApiError::invalid("人物 ID 重复"));
        }
        order.push(id);
    }
    let mut outfits = Vec::new();
    for mut popular in legacy_rows(root, "popular", "characters")? {
        let id = popular["id"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("热门角色 ID 无效"))?
            .to_owned();
        let values = popular
            .as_object_mut()
            .unwrap()
            .remove("outfits")
            .ok_or_else(|| ApiError::invalid("角色服装缺失"))?;
        let Value::Array(values) = values else {
            return Err(ApiError::invalid("服装数组无效"));
        };
        for outfit in values {
            let outfit_id = outfit["id"]
                .as_str()
                .ok_or_else(|| ApiError::invalid("服装 ID 无效"))?;
            let key = format!("{id}/{outfit_id}");
            let mut data = json!({"characterId":id,"outfit":null});
            data["outfit"] = outfit;
            outfits.push(record("outfit", key, data, outfits.len()));
        }
        if !characters.contains_key(&id) {
            order.push(id.clone());
        }
        characters
            .entry(id.clone())
            .or_insert_with(|| json!({"id":id}))["popular"] = popular;
    }
    let mut records = order
        .iter()
        .enumerate()
        .map(|(index, id)| {
            record(
                "character",
                id.clone(),
                characters.remove(id).unwrap(),
                index,
            )
        })
        .collect::<Vec<_>>();
    records.extend(outfits);
    let (_, scenes) = crate::maintenance::state::load_scenes(root)
        .map_err(|e| ApiError::new(e.status.as_u16(), e.code, e.message))?;
    for (kind, rows) in [
        ("scene", scenes),
        ("blueprint", legacy_rows(root, "blueprints", "blueprints")?),
    ] {
        for (index, value) in rows.into_iter().enumerate() {
            records.push(record(
                kind,
                value["id"]
                    .as_str()
                    .ok_or_else(|| ApiError::invalid("场景 ID 无效"))?
                    .into(),
                value,
                index,
            ));
        }
    }
    for name in ["curation", "tags", "prompt-pinned-scenes", "retired-scenes"] {
        let path = root.join("data").join(format!("{name}.json"));
        let value = if path.exists() {
            read(root, &format!("{name}.json"))?
        } else if name == "retired-scenes" {
            json!({"version":1,"records":[]})
        } else {
            return Err(ApiError::invalid(format!("缺少 {name}")));
        };
        records.push(record("document", name.into(), value, 0));
    }
    if root.join("data/loras.json").is_file() {
        records.push(record(
            "document",
            "loras".into(),
            read(root, "loras.json")?,
            0,
        ));
    }
    if root.join("data/tags/manifest.json").is_file() {
        records.push(record(
            "document",
            "tag-dictionary-policy".into(),
            read(root, "tags/manifest.json")?
                .get_mut("dictionary")
                .map(Value::take)
                .unwrap_or(json!({})),
            0,
        ));
    }
    Ok(records)
}
impl Catalog {
    pub(super) fn migrate_seed_provenance(&mut self) -> Result<()> {
        let policy: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM catalog_meta WHERE key='seedPolicy'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if policy.as_deref() == Some("2") {
            return Ok(());
        }
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let policy: Option<String> = transaction
            .query_row(
                "SELECT value FROM catalog_meta WHERE key='seedPolicy'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        match policy.as_deref() {
            Some("2") => (),
            None => {
                // Old databases recorded personal migration input as defaults.
                // Neither current records nor today's bundle can prove those
                // historical defaults. Discard only that unproven comparison
                // baseline; keep all working records, tombstones and history.
                transaction.execute("DELETE FROM content_seed", [])?;
                transaction.execute(
                    "INSERT INTO catalog_meta(key,value) VALUES('seedPolicy','2')",
                    [],
                )?;
            }
            _ => {
                return Err(ApiError::new(
                    503,
                    "CATALOG_SEED_POLICY",
                    "内容库基线版本不受支持，请使用匹配版本的程序",
                ));
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub(super) fn initialize(&mut self, build_fts: bool) -> Result<()> {
        use rayon::prelude::*;
        let snapshot = self.options.source.join("data/catalog");
        let has_snapshot = huiyu_core::config::has_catalog_snapshot(&snapshot);
        let (records, retired) = if has_snapshot {
            snapshots::read(&snapshot)?
        } else {
            (legacy(&self.options.source)?, Vec::new())
        };
        // Personal legacy data is the working authority, never proof of the
        // original defaults. Unknown baselines stay absent so imports preserve
        // those records instead of treating personal edits as untouched seeds.
        let same_as_records = has_snapshot
            && self.options.seed_source.as_ref().is_none_or(|source| {
                snapshots::same_packed_bytes(&snapshot, &source.join("data/catalog"))
            });
        let separate_seeds = if let Some(source) = &self.options.seed_source
            && !same_as_records
        {
            let seed_snapshot = source.join("data/catalog");
            if huiyu_core::config::has_catalog_snapshot(&seed_snapshot) {
                Some(snapshots::read(&seed_snapshot)?)
            } else {
                Some((legacy(source)?, Vec::new()))
            }
        } else {
            None
        };

        let all_records: Vec<(&Record, bool)> = records
            .iter()
            .map(|r| (r, false))
            .chain(retired.iter().map(|r| (r, true)))
            .collect();
        for &(record, _) in &all_records {
            validation::key(&record.kind, &record.id)?;
        }
        let prepared_records: Vec<write::PreparedRecord<'_>> = all_records
            .par_iter()
            .map(|&(record, removed)| write::prepare_record(record, removed))
            .collect::<Result<Vec<_>>>()?;

        let prepared_separate_seeds: Vec<(&Record, bool, Vec<u8>)> =
            if let Some((seeds, retired_seeds)) = &separate_seeds {
                let existing: HashSet<_> = records
                    .iter()
                    .chain(retired.iter())
                    .map(|r| (&r.kind, &r.id))
                    .collect();
                let filtered: Vec<(&Record, bool)> = seeds
                    .iter()
                    .map(|r| (r, false))
                    .chain(retired_seeds.iter().map(|r| (r, true)))
                    .filter(|(r, _)| existing.contains(&(&r.kind, &r.id)))
                    .collect();
                for &(record, _) in &filtered {
                    validation::key(&record.kind, &record.id)?;
                }
                filtered
                    .par_iter()
                    .map(|&(record, removed)| -> Result<(&Record, bool, Vec<u8>)> {
                        Ok((record, removed, codec::encode_record_fast(record)?))
                    })
                    .collect::<Result<Vec<_>>>()?
            } else {
                Vec::new()
            };

        // Temporarily expand the SQLite page cache and use NORMAL sync while
        // seeding a brand-new uninitialized database (before `schema='1'` and
        // `identity.json` exist), then restore FULL durability right after commit.
        let _ = self
            .connection
            .execute_batch("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536;");
        let init_result = (|| -> Result<()> {
            let transaction = self
                .connection
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if transaction.query_row(
                "SELECT count(*) FROM catalog_meta WHERE key='schema'",
                [],
                |r| r.get::<_, i64>(0),
            )? > 0
            {
                return Ok(());
            }
            let batch = "migration";
            let at = now();
            {
                let mut record_stmt = transaction.prepare_cached(write::UPSERT_RECORD_SQL)?;
                let mut history_stmt = transaction.prepare_cached(
                    "INSERT INTO content_history(batch,kind,id,revision,at,record,deleted) VALUES(?1,?2,?3,?4,?5,?6,?7)",
                )?;
                let mut seed_stmt = transaction.prepare_cached(
                    "INSERT INTO content_seed(kind,id,record,deleted) VALUES(?1,?2,?3,?4)",
                )?;
                for item in &prepared_records {
                    write::put_prepared_with(&mut record_stmt, item)?;
                    history_stmt.execute(params![
                        batch,
                        item.record.kind,
                        item.record.id,
                        item.record.revision,
                        &at,
                        &item.encoded_blob,
                        item.removed
                    ])?;
                    if same_as_records {
                        seed_stmt.execute(params![
                            item.record.kind,
                            item.record.id,
                            &item.encoded_blob,
                            item.removed
                        ])?;
                    }
                }
                for (record, removed, encoded) in &prepared_separate_seeds {
                    seed_stmt.execute(params![record.kind, record.id, encoded, removed])?;
                }
            }
            // Build base and derived B-tree indexes bottom-up in this same atomic
            // transaction after all rows are loaded. Server cold-start can defer
            // the ~3s FTS5 trigram rebuild to a background task after `ready`.
            transaction.execute_batch(BASE_INDEXES_SQL)?;
            indexes::create_btree_in_transaction(&transaction)?;
            if build_fts {
                indexes::create_fts_in_transaction(&transaction)?;
            }
            transaction.execute("INSERT INTO catalog_meta(key,value) VALUES('schema','1'),('seedPolicy','2'),('version','1'),('importedAt',?1)",[at])?;
            // Initial import preserves legacy content exactly. Editing subsequently
            // validates the affected relationships; no normalizer rewrites the seed.
            transaction.commit()?;
            Ok(())
        })();
        let _ = self
            .connection
            .execute_batch("PRAGMA synchronous=FULL; PRAGMA cache_size=-16384;");
        init_result
    }
}
