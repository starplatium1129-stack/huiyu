mod packed;
mod publication;

use super::*;
use rayon::prelude::*;
use sha2::{Digest, Sha256};
#[derive(Default)]
pub struct Scope {
    pub characters: Vec<String>,
    pub records: Vec<(String, String)>,
}
#[derive(Default)]
struct SnapshotIdentity {
    manifest: [u8; 32],
    // Index by the output name, retaining the actual name listed in the input manifest.
    files: std::collections::HashMap<String, (String, [u8; 32])>,
}

impl SnapshotIdentity {
    fn matches(&self, directory: &Path) -> Result<bool> {
        let digest = |name: &str| -> Result<[u8; 32]> {
            let bytes = std::fs::read(directory.join(name))?;
            Ok(*blake3::hash(&bytes).as_bytes())
        };
        if self.manifest != digest("manifest.json")? {
            return Ok(false);
        }
        let entries: Vec<&(String, [u8; 32])> = self.files.values().collect();
        entries.par_iter().try_for_each(|(name, expected)| -> Result<()> {
            if *expected != digest(name)? {
                return Err(ApiError::new(409, "CATALOG_EXPORT_CONFLICT", "mismatch"));
            }
            Ok(())
        }).map(|()| true).or_else(|err| {
            if err.code == "CATALOG_EXPORT_CONFLICT" {
                Ok(false)
            } else {
                Err(err)
            }
        })
    }
}

impl Scope {
    fn partial(&self) -> bool {
        !self.characters.is_empty() || !self.records.is_empty()
    }
}
pub(super) fn same_packed_bytes(left: &Path, right: &Path) -> bool {
    packed::same_bytes(left, right)
}
pub(super) fn read(directory: &Path) -> Result<(Vec<Record>, Vec<Record>)> {
    if let Some(db) = packed::open(directory)? {
        return packed::read(&db);
    }
    read_snapshot(directory, None)
}
fn read_snapshot(
    directory: &Path,
    mut identity: Option<&mut SnapshotIdentity>,
) -> Result<(Vec<Record>, Vec<Record>)> {
    let manifest_bytes = std::fs::read(directory.join("manifest.json"))?;
    let want_hash = identity.is_some();
    if let Some(identity) = identity.as_deref_mut() {
        identity.manifest = *blake3::hash(&manifest_bytes).as_bytes();
    }
    let mut manifest: Value = serde_json::from_slice(&manifest_bytes)?;
    if manifest["version"] != 1 {
        return Err(ApiError::invalid("快照格式版本无效"));
    }
    let file_entries = manifest["files"]
        .as_array()
        .ok_or_else(|| ApiError::invalid("快照清单缺少 files"))?;
    let mut names = Vec::with_capacity(file_entries.len());
    for entry in file_entries {
        let name = entry
            .as_str()
            .ok_or_else(|| ApiError::invalid("快照文件名无效"))?;
        if !name.ends_with(".json")
            || name.contains(['\\', ':'])
            || name.split('/').any(|p| p.is_empty() || p.starts_with('.'))
        {
            return Err(ApiError::invalid("快照路径无效"));
        }
        names.push(name.to_owned());
    }
    let parsed: Vec<(String, Record, Option<[u8; 32]>)> = names
        .into_par_iter()
        .map(|name| -> Result<(String, Record, Option<[u8; 32]>)> {
            let bytes = std::fs::read(directory.join(&name))?;
            let record: Record = serde_json::from_slice(&bytes)?;
            validation::key(&record.kind, &record.id)?;
            let digest = want_hash.then(|| *blake3::hash(&bytes).as_bytes());
            Ok((name, record, digest))
        })
        .collect::<Result<Vec<_>>>()?;

    let mut records = Vec::with_capacity(parsed.len());
    let mut seen = std::collections::HashSet::with_capacity(parsed.len());
    for (name, record, digest) in parsed {
        if record.revision < 1 || !seen.insert((record.kind.clone(), record.id.clone())) {
            return Err(ApiError::invalid("快照 ID 重复或修订无效"));
        }
        if let (Some(identity), Some(hash)) = (identity.as_deref_mut(), digest) {
            let key = snapshot_name(&record.kind, &record.id);
            if identity.files.insert(key, (name, hash)).is_some() {
                return Err(ApiError::invalid("导出文件名冲突"));
            }
        }
        records.push(record);
    }
    let retired: Vec<Record> = serde_json::from_value(
        manifest
            .get_mut("retired")
            .map(Value::take)
            .unwrap_or(json!([])),
    )?;
    for record in &retired {
        validation::key(&record.kind, &record.id)?;
        if record.revision < 1 || !seen.insert((record.kind.clone(), record.id.clone())) {
            return Err(ApiError::invalid("退役记录 ID 重复或修订无效"));
        }
    }
    Ok((records, retired))
}
impl Catalog {
    pub fn matches_bundled_records(
        &self,
        directory: &Path,
        keys: &[[String; 2]],
    ) -> Result<bool> {
        let transaction = self.connection.unchecked_transaction()?;
        let bundled = packed::open(directory)?;
        for [kind, id] in keys {
            validation::key(kind, id)?;
            let expected: Record = if let Some(db) = &bundled {
                let Some(record) = packed::find(db, kind, id)? else {
                    return Ok(false);
                };
                record
            } else {
                let path = directory.join(snapshot_name(kind, id));
                serde_json::from_reader(std::io::BufReader::new(std::fs::File::open(path)?))?
            };
            if expected.kind != *kind
                || expected.id != *id
                || self.get(kind, id)?.data != expected.data
            {
                return Ok(false);
            }
        }
        transaction.commit()?;
        Ok(true)
    }

    pub fn snapshot(&self) -> Result<Value> {
        self.snapshot_selected(&Scope::default())
    }
    pub fn snapshot_selected(&self, scope: &Scope) -> Result<Value> {
        let (records, retired) = self.snapshot_records(scope)?;
        snapshot_value(records, retired)
    }
    fn snapshot_records(&self, scope: &Scope) -> Result<(Vec<Record>, Vec<Record>)> {
        let transaction = self
            .connection
            .is_autocommit()
            .then(|| self.connection.unchecked_transaction())
            .transpose()?;
        let mut filters = Vec::new();
        let mut values = Vec::<String>::new();
        for id in &scope.characters {
            validation::key("character", id)?;
            let exists: bool = self.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM content_records WHERE kind='character' AND id=?1)",
                [id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(ApiError::invalid(format!("人物不存在：{id}")));
            }
            values.push(id.clone());
            filters.push(format!("character_id=?{}", values.len()));
        }
        for (kind, id) in &scope.records {
            validation::key(kind, id)?;
            let exists: bool = self.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM content_records WHERE kind=?1 AND id=?2)",
                params![kind, id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(ApiError::invalid(format!("记录不存在：{kind}:{id}")));
            }
            values.extend([kind.clone(), id.clone()]);
            filters.push(format!(
                "(kind=?{} AND id=?{})",
                values.len() - 1,
                values.len()
            ));
        }
        let filter = if filters.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", filters.join(" OR "))
        };
        let mut statement = self.connection.prepare(&format!(
            "SELECT {COLUMNS},deleted FROM content_records{filter} ORDER BY kind,sort_order,id"
        ))?;
        let raw_rows: Vec<(String, String, i64, i64, Option<String>, Option<String>, String, bool)> =
            statement
                .query_map(rusqlite::params_from_iter(values), |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(transaction) = transaction {
            transaction.commit()?;
        }
        let parsed: Vec<(Record, bool)> = raw_rows
            .into_par_iter()
            .map(|(kind, id, revision, sort_order, created_at, updated_at, payload, removed)| -> Result<(Record, bool)> {
                let data: Value = serde_json::from_str(&payload)?;
                Ok((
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
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut records = Vec::with_capacity(parsed.len());
        let mut retired = Vec::new();
        for (record, removed) in parsed {
            if removed {
                retired.push(record);
            } else {
                records.push(record);
            }
        }
        Ok((records, retired))
    }
}

fn snapshot_name(kind: &str, id: &str) -> String {
    let digest = hex::encode(Sha256::digest(id.as_bytes()));
    let label: String = id
        .chars()
        .take(120)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("{kind}/{label}-{}.json", &digest[..12])
}
fn snapshot_value(records: Vec<Record>, retired: Vec<Record>) -> Result<Value> {
    let mut value = json!({"version":1,"records":null,"retired":null});
    for (field, records) in [("records", records), ("retired", retired)] {
        value[field] = Value::Array(
            records
                .into_iter()
                .map(Record::into_value)
                .collect::<serde_json::Result<Vec<_>>>()?,
        );
    }
    Ok(value)
}
