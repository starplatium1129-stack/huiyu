use super::*;
#[derive(PartialEq, Eq)]
pub(super) enum Policy {
    Strict,
    PreserveLocal,
    SyncBundle,
}

#[derive(Deserialize)]
pub(super) struct ImportSnapshot {
    pub version: Value,
    pub records: Vec<Record>,
    #[serde(default)]
    pub retired: Vec<Record>,
}

fn same(left: &Record, right: &Record) -> bool {
    left.data == right.data && left.sort_order == right.sort_order
}
impl Catalog {
    pub fn import(&mut self, snapshot: &Value, preview: bool) -> Result<Value> {
        self.import_with_policy(snapshot, preview, Policy::Strict)
    }
    pub(super) fn import_with_policy(
        &mut self,
        snapshot: &Value,
        preview: bool,
        policy: Policy,
    ) -> Result<Value> {
        if snapshot["version"] != 1 {
            return Err(ApiError::invalid("快照版本无效"));
        }
        let records = Vec::<Record>::deserialize(&snapshot["records"])?;
        let retired = match snapshot.get("retired") {
            Some(value) => Vec::<Record>::deserialize(value)?,
            None => Vec::new(),
        };
        self.import_records_with_policy(records, retired, preview, policy)
    }
    pub(super) fn import_snapshot_with_policy(
        &mut self,
        snapshot: ImportSnapshot,
        preview: bool,
        policy: Policy,
    ) -> Result<Value> {
        if snapshot.version != 1 {
            return Err(ApiError::invalid("快照版本无效"));
        }
        self.import_records_with_policy(snapshot.records, snapshot.retired, preview, policy)
    }
    fn import_records_with_policy(
        &mut self,
        records: Vec<Record>,
        retired: Vec<Record>,
        preview: bool,
        policy: Policy,
    ) -> Result<Value> {
        if records.is_empty() && retired.is_empty() {
            return Err(ApiError::invalid("快照不能为空"));
        }
        let mut changes = Vec::new();
        let mut preserved = Vec::new();
        let mut newer_records = Vec::new();
        let mut kept_newer = Vec::new();
        let mut seed_changes = 0;
        let mut pins_match_bundle = false;
        let mut seeds = records
            .into_iter()
            .map(|r| (r, false))
            .chain(retired.into_iter().map(|r| (r, true)))
            .collect::<Vec<_>>();
        let mut seen = std::collections::HashSet::with_capacity(seeds.len());
        for (incoming, _) in &seeds {
            validation::key(&incoming.kind, &incoming.id)?;
            if incoming.revision < 1 {
                return Err(ApiError::invalid("快照修订必须为正整数"));
            }
            if !seen.insert((incoming.kind.clone(), incoming.id.clone())) {
                return Err(ApiError::invalid("快照记录重复"));
            }
        }

        let bulk = seeds.len() >= 64;
        let read = self.connection.unchecked_transaction()?;
        let (mut bulk_current, mut bulk_seeds) = if bulk {
            use rayon::prelude::*;
            let wanted: std::collections::HashSet<(&str, &str)> = seeds
                .iter()
                .map(|(r, _)| (r.kind.as_str(), r.id.as_str()))
                .collect();
            let mut raw_current = Vec::with_capacity(wanted.len());
            {
                let mut stmt = read.prepare_cached(&format!(
                    "SELECT {COLUMNS},deleted FROM content_records"
                ))?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let kind = text_column(r, 0)?;
                    let id = text_column(r, 1)?;
                    if !wanted.contains(&(kind, id)) {
                        continue;
                    }
                    raw_current.push((
                        kind.to_owned(),
                        id.to_owned(),
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, bool>(7)?,
                    ));
                }
            }
            let mut raw_seeds = Vec::with_capacity(wanted.len());
            {
                let mut stmt =
                    read.prepare_cached("SELECT kind,id,record,deleted FROM content_seed")?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let kind = text_column(r, 0)?;
                    let id = text_column(r, 1)?;
                    if !wanted.contains(&(kind, id)) {
                        continue;
                    }
                    let (raw, is_blob) = match r.get_ref(2)? {
                        rusqlite::types::ValueRef::Text(b) => (b.to_vec(), false),
                        rusqlite::types::ValueRef::Blob(b) => (b.to_vec(), true),
                        other => {
                            return Err(rusqlite::Error::InvalidColumnType(
                                2,
                                "record".into(),
                                other.data_type(),
                            )
                            .into());
                        }
                    };
                    raw_seeds.push((kind.to_owned(), id.to_owned(), raw, is_blob, r.get::<_, bool>(3)?));
                }
            }
            let current_map: std::collections::HashMap<(String, String), (Record, bool)> =
                raw_current
                    .into_par_iter()
                    .map(|(kind, id, revision, sort_order, created_at, updated_at, payload, removed)| -> Result<((String, String), (Record, bool))> {
                        let data: Value = serde_json::from_str(&payload)?;
                        let key = (kind.clone(), id.clone());
                        Ok((
                            key,
                            (
                                Record {
                                    kind,
                                    id,
                                    revision,
                                    sort_order,
                                    created_at,
                                    updated_at,
                                    data,
                                },
                                removed,
                            ),
                        ))
                    })
                    .collect::<Result<std::collections::HashMap<_, _>>>()?;
            let seed_map: std::collections::HashMap<(String, String), (Record, bool)> = raw_seeds
                .into_par_iter()
                .map(|(kind, id, raw, is_blob, deleted)| -> Result<((String, String), (Record, bool))> {
                    let val_ref = if is_blob {
                        rusqlite::types::ValueRef::Blob(&raw)
                    } else {
                        rusqlite::types::ValueRef::Text(&raw)
                    };
                    let codec::StoredPayload::Full(json_bytes) = codec::decode_stored(val_ref, 2)? else {
                        return Err(ApiError::new(
                            503,
                            "CATALOG_CORRUPT",
                            "content_seed 包含不支持的增量记录",
                        ));
                    };
                    let record: Record = serde_json::from_slice(&json_bytes)?;
                    Ok(((kind, id), (record, deleted)))
                })
                .collect::<Result<std::collections::HashMap<_, _>>>()?;
            (Some(current_map), Some(seed_map))
        } else {
            (None, None)
        };
        let mut current_query = (!bulk)
            .then(|| {
                read.prepare_cached(&format!(
                    "SELECT {COLUMNS},deleted FROM content_records WHERE kind=?1 AND id=?2"
                ))
            })
            .transpose()?;
        let mut seed_query = (!bulk)
            .then(|| {
                read.prepare_cached("SELECT record,deleted FROM content_seed WHERE kind=?1 AND id=?2")
            })
            .transpose()?;
        for (incoming, bundle_removed) in &mut seeds {
            let removed = *bundle_removed;
            let current = if let Some(map) = bulk_current.as_mut() {
                map.remove(&(incoming.kind.clone(), incoming.id.clone()))
            } else {
                current_query
                    .as_mut()
                    .unwrap()
                    .query_row(params![incoming.kind, incoming.id], |r| {
                        Ok((row(r)?, r.get::<_, bool>(7)?))
                    })
                    .optional()?
            };
            let base = if let Some(map) = bulk_seeds.as_mut() {
                map.remove(&(incoming.kind.clone(), incoming.id.clone()))
            } else {
                seed_query
                    .as_mut()
                    .unwrap()
                    .query_row(params![incoming.kind, incoming.id], |r| {
                        Ok((codec::decode_record_column(r, 0)?, r.get::<_, bool>(1)?))
                    })
                    .optional()?
            };
            if policy == Policy::SyncBundle
                && let Some((accepted, _)) = &base
                && provenance::older_revision(incoming, accepted)?
            {
                kept_newer.push(json!({"kind":incoming.kind, "id":incoming.id,
                    "incomingRevision":incoming.revision, "acceptedRevision":accepted.revision}));
                newer_records.push(
                    current
                        .ok_or_else(|| ApiError::invalid("已接收的上游记录缺少对应的本地记录"))?,
                );
                // Recheck this baseline in the write transaction too. It must
                // never be replaced by the stale bundle or by the local edit.
                (*incoming, *bundle_removed) = base.unwrap();
                continue;
            }
            // A preserved local row can accept a new upstream seed without
            // producing a visible edit in items. Report that work to deployment.
            if policy == Policy::SyncBundle
                && base.as_ref().is_none_or(|(accepted, deleted)| {
                    *deleted != removed
                        || accepted.revision != incoming.revision
                        || accepted.created_at != incoming.created_at
                        || accepted.updated_at != incoming.updated_at
                        || !same(accepted, incoming)
                })
            {
                seed_changes += 1;
            }
            let equal = current
                .as_ref()
                .is_some_and(|(r, old_removed)| same(r, incoming) && *old_removed == removed);
            if policy == Policy::SyncBundle
                && incoming.kind == "document"
                && incoming.id == "prompt-pinned-scenes"
            {
                pins_match_bundle = equal;
            }
            let untouched = !equal
                && current.as_ref().zip(base.as_ref()).is_some_and(
                    |((r, old_removed), (b, base_removed))| {
                        same(r, b) && old_removed == base_removed
                    },
                );
            let incoming_unchanged = !equal
                && base
                    .as_ref()
                    .is_some_and(|(b, base_removed)| same(b, incoming) && *base_removed == removed);
            // Preserve the complete local record, including metadata, on repeat
            // imports too. The original incoming record remains the new seed;
            // a local record must never be mistaken for the upstream baseline.
            if policy != Policy::Strict
                && !equal
                && !untouched
                && let Some(current) = current
            {
                preserved.push(current);
                continue;
            }
            let created_at = current
                .as_ref()
                .filter(|(r, _)| r.created_at.is_none())
                .and(incoming.created_at.clone());
            if !equal && !incoming_unchanged {
                if current.is_some() && !untouched {
                    return Err(ApiError::new(
                        409,
                        "CATALOG_IMPORT_CONFLICT",
                        format!(
                            "导入与本地修改冲突：{}:{}；本地内容保留，请先比较后合并",
                            incoming.kind, incoming.id
                        ),
                    ));
                }
                if current.as_ref().is_some_and(|(_, removed)| *removed) {
                    return Err(ApiError::invalid("快照不能重新启用已退役身份"));
                }
                changes.push(Change {
                    kind: incoming.kind.clone(),
                    id: incoming.id.clone(),
                    expected_revision: current.as_ref().map_or(0, |(r, _)| r.revision),
                    data: Some(incoming.data.clone()),
                    patch: None,
                    sort_order: Some(incoming.sort_order),
                    created_at,
                    remove: removed,
                });
            } else if created_at.is_some() && current.as_ref().is_some_and(|(_, removed)| !*removed)
            {
                let record = current.unwrap().0;
                changes.push(Change {
                    kind: record.kind,
                    id: record.id,
                    expected_revision: record.revision,
                    data: Some(record.data),
                    patch: None,
                    sort_order: None,
                    created_at,
                    remove: false,
                });
            }
        }
        drop(current_query);
        drop(seed_query);
        read.commit()?;
        let mut receipt =
            self.apply_with_seeds(&changes, preview, &seeds, &preserved, &newer_records)?;
        if policy == Policy::SyncBundle {
            receipt["keptNewer"] = Value::Array(kept_newer);
            receipt["seedChanges"] = json!(seed_changes);
            receipt["pinsMatchBundle"] = json!(pins_match_bundle);
        }
        Ok(receipt)
    }
}
