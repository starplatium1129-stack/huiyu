use super::*;

pub(super) fn same(left: &Record, right: &Record) -> bool {
    left.data == right.data && left.sort_order == right.sort_order
}

/// Local revisions cannot be compared across databases. An export may advance a
/// target only when its content is a known ancestor/default of this authority.
pub(super) fn export_ancestor(
    connection: &Connection,
    previous: &Record,
    was_removed: bool,
    incoming: &Record,
    removed: bool,
) -> Result<()> {
    if same(previous, incoming) && was_removed == removed {
        return Ok(());
    }
    if !was_removed || removed {
        let mut history = connection.prepare_cached(
            "SELECT revision,record,deleted FROM content_history WHERE kind=?1 AND id=?2 AND revision<=?3 ORDER BY revision ASC",
        )?;
        let mut rows = history.query(params![incoming.kind, incoming.id, incoming.revision])?;
        let mut decoded_by_rev = std::collections::HashMap::new();
        while let Some(row) = rows.next()? {
            let revision: i64 = row.get(0)?;
            let value = codec::decode_history_stream_value(
                row.get_ref(1)?,
                1,
                revision,
                &mut decoded_by_rev,
            )?;
            let record: Record = serde_json::from_value(value)?;
            if same(previous, &record) && was_removed == row.get::<_, bool>(2)? {
                return Ok(());
            }
        }
        let seed: Option<(Record, bool)> = connection
            .prepare_cached("SELECT record,deleted FROM content_seed WHERE kind=?1 AND id=?2")?
            .query_row(params![incoming.kind, incoming.id], |row| {
                Ok((codec::decode_record_column(row, 0)?, row.get(1)?))
            })
            .optional()?;
        if let Some((record, deleted)) = seed {
            if same(previous, &record) && was_removed == deleted {
                return Ok(());
            }
        }
    }
    Err(ApiError::new(
        409,
        "CATALOG_EXPORT_CONFLICT",
        format!(
            "不能覆盖来源不一致或较新的项目记录 {}:{}；目标不是本工作库的已知历史，请先比较并合并后再导出",
            incoming.kind, incoming.id,
        ),
    ))
}

fn updated_at(record: &Record) -> Result<Option<chrono::DateTime<chrono::FixedOffset>>> {
    record
        .updated_at
        .as_deref()
        .map(chrono::DateTime::parse_from_rfc3339)
        .transpose()
        .map_err(|_| ApiError::invalid("快照 updatedAt 不是有效的 RFC3339 时间"))
}

/// Only a strictly lower upstream revision is safe to skip during deployment.
/// Conflicting contents at one revision or contradictory dates require review.
pub(super) fn older_revision(incoming: &Record, accepted: &Record) -> Result<bool> {
    if incoming.revision >= accepted.revision {
        return Ok(false);
    }
    let dates = updated_at(incoming)?.zip(updated_at(accepted)?);
    Ok(dates.is_none_or(|(incoming, accepted)| incoming <= accepted))
}

/// Checks an existing seed baseline against an incoming upstream record.
/// Returns `true` when `content_seed` should be updated (changed content/metadata or legacy text).
pub(super) fn check_seed_update(
    before: &Record,
    deleted: bool,
    is_blob: bool,
    incoming: &Record,
    removed: bool,
) -> Result<bool> {
    let changed = !same(before, incoming) || deleted != removed;
    let before_time = updated_at(before)?;
    let next_time = updated_at(incoming)?;
    let stale = incoming.revision < before.revision
        || (incoming.revision == before.revision && changed)
        || (before_time.is_some() && next_time < before_time);
    if stale {
        return Err(ApiError::new(
            409,
            "CATALOG_SNAPSHOT_STALE",
            format!(
                "快照回退被拒绝 {}:{}：传入修订 {}，已接收的上游修订 {}；请从正确工作库重新导出，个人内容和原基线均未改写",
                incoming.kind, incoming.id, incoming.revision, before.revision,
            ),
        ));
    }
    let metadata_changed = before.revision != incoming.revision
        || before.created_at != incoming.created_at
        || before.updated_at != incoming.updated_at;
    Ok(changed || metadata_changed || !is_blob)
}

/// Bundle records share a previously accepted upstream baseline. This checks
/// upstream metadata, never the user's independent local revision counter.
/// Returns `true` when `content_seed` should be inserted/updated (new, changed, or legacy uncompressed).
pub(super) fn seed_update(connection: &Connection, incoming: &Record, removed: bool) -> Result<bool> {
    let seed: Option<(Record, bool, bool)> = connection
        .prepare_cached("SELECT record,deleted FROM content_seed WHERE kind=?1 AND id=?2")?
        .query_row(params![incoming.kind, incoming.id], |row| {
            let is_blob = matches!(row.get_ref(0)?, rusqlite::types::ValueRef::Blob(_));
            Ok((codec::decode_record_column(row, 0)?, row.get(1)?, is_blob))
        })
        .optional()?;
    let Some((before, deleted, is_blob)) = seed else {
        return Ok(true);
    };
    check_seed_update(&before, deleted, is_blob, incoming, removed)
}

/// Bulk parallel validation of `content_seed` baselines for large imports.
pub(super) fn dirty_seed_indices(
    connection: &Connection,
    seeds: &[(Record, bool)],
) -> Result<Vec<usize>> {
    if seeds.len() < 64 {
        let mut dirty = Vec::new();
        for (index, (record, removed)) in seeds.iter().enumerate() {
            if seed_update(connection, record, *removed)? {
                dirty.push(index);
            }
        }
        return Ok(dirty);
    }
    use rayon::prelude::*;
    let wanted: std::collections::HashSet<(&str, &str)> = seeds
        .iter()
        .map(|(r, _)| (r.kind.as_str(), r.id.as_str()))
        .collect();
    let mut raw_seeds: Vec<(String, String, Vec<u8>, bool, bool)> = Vec::with_capacity(wanted.len());
    {
        let mut stmt = connection.prepare_cached("SELECT kind,id,record,deleted FROM content_seed")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let kind = text_column(row, 0)?;
            let id = text_column(row, 1)?;
            if !wanted.contains(&(kind, id)) {
                continue;
            }
            let (raw, is_blob) = match row.get_ref(2)? {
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
            raw_seeds.push((kind.to_owned(), id.to_owned(), raw, is_blob, row.get(3)?));
        }
    }
    let decoded: std::collections::HashMap<(String, String), (Record, bool, bool)> = raw_seeds
        .into_par_iter()
        .map(|(kind, id, raw, is_blob, deleted)| -> Result<((String, String), (Record, bool, bool))> {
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
            Ok(((kind, id), (record, deleted, is_blob)))
        })
        .collect::<Result<std::collections::HashMap<_, _>>>()?;

    let flags: Vec<bool> = seeds
        .par_iter()
        .map(|(incoming, removed)| -> Result<bool> {
            let Some((before, deleted, is_blob)) =
                decoded.get(&(incoming.kind.clone(), incoming.id.clone()))
            else {
                return Ok(true);
            };
            check_seed_update(before, *deleted, *is_blob, incoming, *removed)
        })
        .collect::<Result<Vec<_>>>()?;

    Ok(flags
        .into_iter()
        .enumerate()
        .filter_map(|(i, dirty)| dirty.then_some(i))
        .collect())
}

pub(super) fn export_pins(record: &Record, policy: &Path) -> Result<()> {
    if record.kind != "document" || record.id != "prompt-pinned-scenes" {
        return Ok(());
    }
    let canonical: Value = serde_json::from_slice(&std::fs::read(policy)?)?;
    if record.data != canonical {
        return Err(ApiError::new(
            409,
            "CATALOG_PIN_CONFLICT",
            "导出拒绝覆盖定稿保护基线；工作库与 pin-capture 基线不一致，请先恢复或按单条定稿流程核对",
        ));
    }
    Ok(())
}
