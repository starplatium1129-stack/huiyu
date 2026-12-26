use super::*;
use rayon::prelude::*;
use std::collections::HashMap;

const BROTLI_COMPACT_QUALITY: u32 = 6;
const MAX_DELTA_CHAIN: usize = 16;

struct RawSeed {
    kind: String,
    id: String,
    existing_len: usize,
    is_blob: bool,
    raw_json: Vec<u8>,
}

struct RawHistory {
    sequence: i64,
    revision: i64,
    existing_len: usize,
    is_blob: bool,
    payload: codec::StoredPayload,
}

fn best_full_blob(json_bytes: &[u8]) -> Result<Vec<u8>> {
    let brotli = codec::encode_brotli_bytes(json_bytes, BROTLI_COMPACT_QUALITY)?;
    if json_bytes.len() < 128 {
        let zlib = codec::encode_zlib_bytes(json_bytes)?;
        if zlib.len() < brotli.len() {
            return Ok(zlib);
        }
    }
    Ok(brotli)
}

impl Catalog {
    /// Safely compacts `content_seed`, `content_history`, FTS5 segments, and reclaims
    /// space with `VACUUM`. Every delta is round-trip verified before commit.
    pub fn compact(&mut self) -> Result<Value> {
        let before_bytes = std::fs::metadata(&self.options.database)
            .map(|m| m.len())
            .unwrap_or(0);

        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        // 1. Read all content_seed rows and decode transparently.
        let mut raw_seeds = Vec::new();
        {
            let mut stmt = transaction.prepare("SELECT kind,id,record FROM content_seed")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let kind: String = row.get(0)?;
                let id: String = row.get(1)?;
                let val_ref = row.get_ref(2)?;
                let (is_blob, existing_len) = match val_ref {
                    rusqlite::types::ValueRef::Blob(b) => (true, b.len()),
                    rusqlite::types::ValueRef::Text(t) => (false, t.len()),
                    _ => (false, 0),
                };
                let codec::StoredPayload::Full(raw_json) = codec::decode_stored(val_ref, 2)? else {
                    return Err(ApiError::new(
                        503,
                        "CATALOG_CORRUPT",
                        "content_seed 包含不支持的增量记录",
                    ));
                };
                raw_seeds.push(RawSeed {
                    kind,
                    id,
                    existing_len,
                    is_blob,
                    raw_json,
                });
            }
        }

        // Compress seeds in parallel with rayon.
        let seed_updates: Vec<(String, String, Vec<u8>)> = raw_seeds
            .into_par_iter()
            .map(|item| -> Result<Option<(String, String, Vec<u8>)>> {
                let encoded = best_full_blob(&item.raw_json)?;
                if !item.is_blob || encoded.len() < item.existing_len {
                    Ok(Some((item.kind, item.id, encoded)))
                } else {
                    Ok(None)
                }
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect();

        // 2. Read all content_history rows grouped by (kind, id) in ascending revision order.
        let mut history_groups: Vec<Vec<RawHistory>> = Vec::new();
        {
            let mut stmt = transaction.prepare(
                "SELECT sequence,kind,id,revision,record FROM content_history ORDER BY kind,id,revision ASC",
            )?;
            let mut rows = stmt.query([])?;
            let mut current_key: Option<(String, String)> = None;
            while let Some(row) = rows.next()? {
                let sequence: i64 = row.get(0)?;
                let kind: String = row.get(1)?;
                let id: String = row.get(2)?;
                let revision: i64 = row.get(3)?;
                let val_ref = row.get_ref(4)?;
                let (is_blob, existing_len) = match val_ref {
                    rusqlite::types::ValueRef::Blob(b) => (true, b.len()),
                    rusqlite::types::ValueRef::Text(t) => (false, t.len()),
                    _ => (false, 0),
                };
                let payload = codec::decode_stored(val_ref, 4)?;
                if current_key
                    .as_ref()
                    .is_none_or(|(k, i)| k != &kind || i != &id)
                {
                    current_key = Some((kind, id));
                    history_groups.push(Vec::new());
                }
                history_groups.last_mut().unwrap().push(RawHistory {
                    sequence,
                    revision,
                    existing_len,
                    is_blob,
                    payload,
                });
            }
        }

        // Encode history chains in parallel (Brotli keyframes + round-trip verified HYDB deltas).
        let history_results: Vec<(Vec<(i64, Vec<u8>)>, usize)> = history_groups
            .into_par_iter()
            .map(|group| -> Result<(Vec<(i64, Vec<u8>)>, usize)> {
                let mut decoded_by_rev: HashMap<i64, Value> = HashMap::with_capacity(group.len());
                let mut updates = Vec::new();
                let mut deltas_used = 0usize;
                let mut prev: Option<(i64, Value)> = None;
                let mut chain_len = 0usize;

                for item in group {
                    let (value, raw_json) = match item.payload {
                        codec::StoredPayload::Full(raw) => {
                            let val: Value = serde_json::from_slice(&raw)?;
                            (val, Some(raw))
                        }
                        codec::StoredPayload::Delta {
                            base_revision,
                            patch_json,
                        } => {
                            let mut base = decoded_by_rev
                                .get(&base_revision)
                                .ok_or_else(|| {
                                    ApiError::new(503, "CATALOG_CORRUPT", "历史修订基准缺失")
                                })?
                                .clone();
                            let patch: Value = serde_json::from_slice(&patch_json)?;
                            codec::apply_delta(&mut base, &patch)?;
                            (base, None)
                        }
                    };
                    decoded_by_rev.insert(item.revision, value.clone());

                    let json_bytes = match raw_json {
                        Some(raw) => raw,
                        None => serde_json::to_vec(&value)?,
                    };
                    let full_blob = best_full_blob(&json_bytes)?;

                    let mut chosen = full_blob;
                    let mut used_delta = false;
                    if chain_len < MAX_DELTA_CHAIN
                        && let Some((prev_rev, prev_val)) = &prev
                    {
                        let delta = codec::make_delta(prev_val, &value);
                        // Round-trip verify exact losslessness before accepting delta.
                        let mut verify = prev_val.clone();
                        codec::apply_delta(&mut verify, &delta)?;
                        if verify == value {
                            let delta_blob = codec::encode_delta_brotli(
                                *prev_rev,
                                &delta,
                                BROTLI_COMPACT_QUALITY,
                            )?;
                            if delta_blob.len() + 16 < chosen.len() {
                                chosen = delta_blob;
                                used_delta = true;
                            }
                        }
                    }

                    if used_delta {
                        chain_len += 1;
                        deltas_used += 1;
                    } else {
                        chain_len = 0;
                    }

                    if !item.is_blob || chosen.len() < item.existing_len {
                        updates.push((item.sequence, chosen));
                    }
                    prev = Some((item.revision, value));
                }
                Ok((updates, deltas_used))
            })
            .collect::<Result<Vec<_>>>()?;

        let mut seed_compacted = 0usize;
        {
            let mut stmt = transaction
                .prepare_cached("UPDATE content_seed SET record=?1 WHERE kind=?2 AND id=?3")?;
            for (kind, id, blob) in seed_updates {
                stmt.execute(params![blob, kind, id])?;
                seed_compacted += 1;
            }
        }

        let mut history_compacted = 0usize;
        let mut deltas_used = 0usize;
        {
            let mut stmt = transaction
                .prepare_cached("UPDATE content_history SET record=?1 WHERE sequence=?2")?;
            for (updates, deltas) in history_results {
                deltas_used += deltas;
                for (sequence, blob) in updates {
                    stmt.execute(params![blob, sequence])?;
                    history_compacted += 1;
                }
            }
        }

        // 3. Clear search_text on retired (deleted=1) rows; active queries always filter deleted=0.
        let cleared_deleted_search = transaction.execute(
            "UPDATE content_records SET search_text='' WHERE deleted=1 AND search_text != ''",
            [],
        )?;

        // 4. Merge fragmented FTS5 trigram segments into a single compact segment.
        transaction.execute(
            "INSERT INTO catalog_search(catalog_search) VALUES('optimize')",
            [],
        )?;

        transaction.commit()?;

        // 5. Reclaim all freed pages and refresh full SQLite planner stats.
        // Avoid `PRAGMA optimize`, whose implicit analysis_limit truncates
        // `sqlite_stat1` on large tables and misleads query plans onto non-covering indexes.
        self.connection.execute_batch(
            "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; ANALYZE;",
        )?;

        let after_bytes = std::fs::metadata(&self.options.database)
            .map(|m| m.len())
            .unwrap_or(0);
        let saved_bytes = before_bytes.saturating_sub(after_bytes);

        Ok(json!({
            "ok": true,
            "beforeBytes": before_bytes,
            "afterBytes": after_bytes,
            "savedBytes": saved_bytes,
            "seedCompacted": seed_compacted,
            "historyCompacted": history_compacted,
            "deltasUsed": deltas_used,
            "clearedDeletedSearch": cleared_deleted_search,
            "ftsOptimized": true,
            "vacuumed": true,
        }))
    }
}
