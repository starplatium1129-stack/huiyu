use super::*;
use brotli::{CompressorWriter, Decompressor};
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use rusqlite::types::ValueRef;
use std::collections::HashMap;
use std::io::{Read, Write};

pub(super) const MAGIC_ZLIB: &[u8; 4] = b"HYZ1";
pub(super) const MAGIC_BROTLI: &[u8; 4] = b"HYB1";
pub(super) const MAGIC_DELTA_ZLIB: &[u8; 4] = b"HYD1";
pub(super) const MAGIC_DELTA_BROTLI: &[u8; 4] = b"HYDB";

pub(super) enum StoredPayload {
    Full(Vec<u8>),
    Delta {
        base_revision: i64,
        patch_json: Vec<u8>,
    },
}

fn conv_err(column: usize, ty: rusqlite::types::Type, msg: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        column,
        ty,
        Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string())),
    )
}

fn decompress_zlib(input: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut decoder = ZlibDecoder::new(input);
    let mut out = Vec::with_capacity(input.len().saturating_mul(3));
    decoder.read_to_end(&mut out)?;
    Ok(out)
}

fn decompress_brotli(input: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut decoder = Decompressor::new(input, 4096);
    let mut out = Vec::with_capacity(input.len().saturating_mul(3));
    decoder.read_to_end(&mut out)?;
    Ok(out)
}

pub(super) fn encode_zlib_bytes(json_bytes: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(MAGIC_ZLIB.len() + json_bytes.len() / 2);
    out.extend_from_slice(MAGIC_ZLIB);
    let mut encoder = ZlibEncoder::new(out, Compression::default());
    encoder.write_all(json_bytes)?;
    Ok(encoder.finish()?)
}

pub(super) fn encode_brotli_bytes(json_bytes: &[u8], quality: u32) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(MAGIC_BROTLI.len() + json_bytes.len() / 2);
    out.extend_from_slice(MAGIC_BROTLI);
    {
        let mut encoder = CompressorWriter::new(&mut out, 4096, quality, 22);
        encoder.write_all(json_bytes)?;
        encoder.flush()?;
    }
    Ok(out)
}

pub(super) fn encode_record_fast(record: &Record) -> Result<Vec<u8>> {
    let json_bytes = serde_json::to_vec(record)?;
    encode_zlib_bytes(&json_bytes)
}

/// Reuses an already serialized `record.data` JSON string to avoid walking the
/// payload `Value` tree a second time during bulk initialization or writes.
pub(super) fn encode_record_with_payload(record: &Record, payload_json: &str) -> Result<Vec<u8>> {
    let mut json_bytes = Vec::with_capacity(payload_json.len() + 192);
    json_bytes.extend_from_slice(br#"{"kind":"#);
    serde_json::to_writer(&mut json_bytes, &record.kind)?;
    json_bytes.extend_from_slice(br#","id":"#);
    serde_json::to_writer(&mut json_bytes, &record.id)?;
    json_bytes.extend_from_slice(br#","revision":"#);
    serde_json::to_writer(&mut json_bytes, &record.revision)?;
    json_bytes.extend_from_slice(br#","sortOrder":"#);
    serde_json::to_writer(&mut json_bytes, &record.sort_order)?;
    json_bytes.extend_from_slice(br#","createdAt":"#);
    serde_json::to_writer(&mut json_bytes, &record.created_at)?;
    json_bytes.extend_from_slice(br#","updatedAt":"#);
    serde_json::to_writer(&mut json_bytes, &record.updated_at)?;
    json_bytes.extend_from_slice(br#","data":"#);
    json_bytes.extend_from_slice(payload_json.as_bytes());
    json_bytes.push(b'}');
    encode_zlib_bytes(&json_bytes)
}

pub(super) fn encode_delta_brotli(
    base_revision: i64,
    delta: &Value,
    quality: u32,
) -> Result<Vec<u8>> {
    let patch_bytes = serde_json::to_vec(delta)?;
    let mut out = Vec::with_capacity(MAGIC_DELTA_BROTLI.len() + 8 + patch_bytes.len() / 2);
    out.extend_from_slice(MAGIC_DELTA_BROTLI);
    out.extend_from_slice(&base_revision.to_le_bytes());
    {
        let mut encoder = CompressorWriter::new(&mut out, 4096, quality, 22);
        encoder.write_all(&patch_bytes)?;
        encoder.flush()?;
    }
    Ok(out)
}

pub(super) fn decode_stored(value: ValueRef<'_>, column: usize) -> rusqlite::Result<StoredPayload> {
    match value {
        ValueRef::Text(bytes) => Ok(StoredPayload::Full(bytes.to_vec())),
        ValueRef::Blob(bytes) => {
            if bytes.len() < 4 {
                return Err(conv_err(column, rusqlite::types::Type::Blob, "truncated compressed record"));
            }
            let magic = &bytes[..4];
            if magic == MAGIC_ZLIB {
                let raw = decompress_zlib(&bytes[4..])
                    .map_err(|e| conv_err(column, rusqlite::types::Type::Blob, e))?;
                Ok(StoredPayload::Full(raw))
            } else if magic == MAGIC_BROTLI {
                let raw = decompress_brotli(&bytes[4..])
                    .map_err(|e| conv_err(column, rusqlite::types::Type::Blob, e))?;
                Ok(StoredPayload::Full(raw))
            } else if magic == MAGIC_DELTA_ZLIB || magic == MAGIC_DELTA_BROTLI {
                if bytes.len() < 12 {
                    return Err(conv_err(column, rusqlite::types::Type::Blob, "truncated delta record"));
                }
                let base_revision = i64::from_le_bytes(bytes[4..12].try_into().unwrap());
                let patch_json = if magic == MAGIC_DELTA_ZLIB {
                    decompress_zlib(&bytes[12..])
                } else {
                    decompress_brotli(&bytes[12..])
                }
                .map_err(|e| conv_err(column, rusqlite::types::Type::Blob, e))?;
                Ok(StoredPayload::Delta {
                    base_revision,
                    patch_json,
                })
            } else {
                Err(conv_err(
                    column,
                    rusqlite::types::Type::Blob,
                    "unsupported compressed record header",
                ))
            }
        }
        other => Err(rusqlite::Error::InvalidColumnType(
            column,
            "record".into(),
            other.data_type(),
        )),
    }
}

/// Transparently decodes a self-contained record column (legacy JSON TEXT or HYZ1/HYB1 BLOB).
pub(super) fn decode_record_column(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Record> {
    match row.get_ref(column)? {
        ValueRef::Text(bytes) => serde_json::from_slice(bytes).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(e))
        }),
        blob @ ValueRef::Blob(_) => match decode_stored(blob, column)? {
            StoredPayload::Full(raw) => serde_json::from_slice(&raw).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    column,
                    rusqlite::types::Type::Blob,
                    Box::new(e),
                )
            }),
            StoredPayload::Delta { .. } => Err(conv_err(
                column,
                rusqlite::types::Type::Blob,
                "unexpected delta record in standalone column",
            )),
        },
        other => Err(rusqlite::Error::InvalidColumnType(
            column,
            row.as_ref().column_name(column)?.into(),
            other.data_type(),
        )),
    }
}

/// Builds a lossless recursive JSON delta transforming `base` into `target`.
/// Representation:
/// - `Value::Null`: unchanged
/// - `[0, target]`: replace entire value with `target`
/// - `[1, { key: delta, ... }, [removed_keys...]]`: object patch
pub(super) fn make_delta(base: &Value, target: &Value) -> Value {
    if base == target {
        return Value::Null;
    }
    if let (Value::Object(base_map), Value::Object(target_map)) = (base, target) {
        let mut set = serde_json::Map::new();
        for (key, target_val) in target_map {
            match base_map.get(key) {
                None => {
                    set.insert(key.clone(), Value::Array(vec![Value::from(0), target_val.clone()]));
                }
                Some(base_val) => {
                    let sub = make_delta(base_val, target_val);
                    if !sub.is_null() {
                        set.insert(key.clone(), sub);
                    }
                }
            }
        }
        let mut removed = Vec::new();
        for key in base_map.keys() {
            if !target_map.contains_key(key) {
                removed.push(Value::String(key.clone()));
            }
        }
        return Value::Array(vec![Value::from(1), Value::Object(set), Value::Array(removed)]);
    }
    Value::Array(vec![Value::from(0), target.clone()])
}

/// Applies a delta produced by `make_delta` to `base` in place.
pub(super) fn apply_delta(base: &mut Value, delta: &Value) -> Result<()> {
    if delta.is_null() {
        return Ok(());
    }
    let Some(parts) = delta.as_array() else {
        return Err(ApiError::new(503, "CATALOG_CORRUPT", "历史增量格式无效"));
    };
    let tag = parts.first().and_then(Value::as_u64);
    match tag {
        Some(0) if parts.len() == 2 => {
            *base = parts[1].clone();
            Ok(())
        }
        Some(1) if parts.len() == 3 => {
            let (Some(target_map), Some(set_map), Some(removed)) = (
                base.as_object_mut(),
                parts[1].as_object(),
                parts[2].as_array(),
            ) else {
                return Err(ApiError::new(503, "CATALOG_CORRUPT", "历史增量对象结构无效"));
            };
            for key in removed {
                if let Some(key) = key.as_str() {
                    target_map.shift_remove(key);
                }
            }
            for (key, sub_delta) in set_map {
                if let Some(existing) = target_map.get_mut(key) {
                    apply_delta(existing, sub_delta)?;
                } else if let Some(sub_parts) = sub_delta.as_array()
                    && sub_parts.first().and_then(Value::as_u64) == Some(0)
                    && sub_parts.len() == 2
                {
                    target_map.insert(key.clone(), sub_parts[1].clone());
                } else {
                    return Err(ApiError::new(503, "CATALOG_CORRUPT", "历史增量缺失目标键"));
                }
            }
            Ok(())
        }
        _ => Err(ApiError::new(503, "CATALOG_CORRUPT", "历史增量标签不受支持")),
    }
}

/// Decodes a single historical revision (transparently resolving delta chains if present).
pub(super) fn decode_history_revision(
    connection: &Connection,
    kind: &str,
    id: &str,
    target_revision: i64,
) -> Result<Option<Record>> {
    let mut statement = connection.prepare_cached(
        "SELECT revision,record FROM content_history WHERE kind=?1 AND id=?2 AND revision<=?3 ORDER BY revision DESC",
    )?;
    let mut rows = statement.query(params![kind, id, target_revision])?;
    let mut needed = target_revision;
    let mut patches: Vec<Value> = Vec::new();
    let mut base_value: Option<Value> = None;

    while let Some(row) = rows.next()? {
        let rev: i64 = row.get(0)?;
        if rev > needed {
            continue;
        }
        if rev < needed {
            return if patches.is_empty() {
                Ok(None)
            } else {
                Err(ApiError::new(503, "CATALOG_CORRUPT", "历史修订基准缺失"))
            };
        }
        match decode_stored(row.get_ref(1)?, 1)? {
            StoredPayload::Full(raw) => {
                if patches.is_empty() {
                    return Ok(Some(serde_json::from_slice(&raw)?));
                }
                base_value = Some(serde_json::from_slice(&raw)?);
                break;
            }
            StoredPayload::Delta {
                base_revision,
                patch_json,
            } => {
                if base_revision >= rev {
                    return Err(ApiError::new(503, "CATALOG_CORRUPT", "历史增量基准无效"));
                }
                patches.push(serde_json::from_slice(&patch_json)?);
                needed = base_revision;
            }
        }
    }

    let Some(mut value) = base_value else {
        return if patches.is_empty() {
            Ok(None)
        } else {
            Err(ApiError::new(503, "CATALOG_CORRUPT", "历史修订基准缺失"))
        };
    };
    for patch in patches.iter().rev() {
        apply_delta(&mut value, patch)?;
    }
    Ok(Some(serde_json::from_value(value)?))
}

/// Decodes a history row in ascending revision order, caching decoded JSON Values
/// so subsequent delta revisions resolve in O(1) without extra SQL queries.
pub(super) fn decode_history_stream_value(
    row_value: ValueRef<'_>,
    column: usize,
    revision: i64,
    decoded_by_rev: &mut HashMap<i64, Value>,
) -> Result<Value> {
    let value = match decode_stored(row_value, column)? {
        StoredPayload::Full(raw) => serde_json::from_slice::<Value>(&raw)?,
        StoredPayload::Delta {
            base_revision,
            patch_json,
        } => {
            let mut base = decoded_by_rev
                .get(&base_revision)
                .ok_or_else(|| ApiError::new(503, "CATALOG_CORRUPT", "历史修订基准缺失"))?
                .clone();
            let patch: Value = serde_json::from_slice(&patch_json)?;
            apply_delta(&mut base, &patch)?;
            base
        }
    };
    decoded_by_rev.insert(revision, value.clone());
    Ok(value)
}
