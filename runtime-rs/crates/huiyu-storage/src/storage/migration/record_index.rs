use super::*;

// Index only validated identities and fixed-size digests, never bodies, media
// or even arbitrary manifest fields. Oversized legacy manifests use the same
// one-record lookup as before, without rejecting previously accepted data.
#[derive(Clone)]
pub(super) struct RecordProof {
    pub(super) sha256: Box<str>,
    pub(super) bytes: Option<u64>,
    pub(super) fields: Box<str>,
}

impl RecordProof {
    fn from_entry(entry: &Value) -> Result<Self> {
        let fields = entry
            .as_object()
            .ok_or_else(|| format_error("Invalid migration record manifest"))?
            .iter()
            .filter(|(field, _)| !["id", "sha256", "bytes"].contains(&field.as_str()));
        Ok(Self {
            sha256: string(entry, "sha256")?.into(),
            bytes: entry["bytes"].as_u64(),
            fields: fingerprint_object(fields).into_boxed_str(),
        })
    }
}

pub(in crate::storage) struct RecordIndex {
    id: String,
    principal: String,
    fingerprint: String,
    data_version: i64,
    records: HashMap<Box<str>, RecordProof>,
}

impl RecordIndex {
    pub(super) fn build(
        c: &Context,
        id: &str,
        principal: &str,
        session: &Session,
    ) -> Result<Option<Self>> {
        let entries = session.envelope["records"]
            .as_array()
            .ok_or_else(|| format_error("Invalid migration record manifest"))?;
        // One writer, one index. At most 2 MiB of keys and 2 MiB of digest
        // strings, plus the bounded hash table. The HTTP envelope limit is 2 MiB.
        let mut remaining = 2 * 1024 * 1024usize;
        if entries.len() > 16_384 || id.len() + principal.len() > remaining {
            return Ok(None);
        }
        remaining -= id.len() + principal.len();
        let mut records = HashMap::with_capacity(entries.len());
        for entry in entries {
            c.check_cancel()?;
            let key = string(entry, "id")?;
            if key.len() > remaining || !entry["sha256"].as_str().is_some_and(media::valid_hash) {
                return Ok(None);
            }
            remaining -= key.len();
            records.insert(key.into(), RecordProof::from_entry(entry)?);
        }
        Ok(Some(Self {
            id: id.into(),
            principal: principal.into(),
            fingerprint: string(&session.envelope, "fingerprint")?.into(),
            data_version: session.data_version,
            records,
        }))
    }
}

pub(super) fn expected_record(
    c: &mut Context,
    id: &str,
    principal: &str,
    item: &str,
) -> Result<(Option<RecordProof>, Option<i64>)> {
    // This connection never rewrites an envelope. Recheck live ownership,
    // state and fingerprint; any other connection's commit also invalidates
    // the index, even when it happens to retain the fingerprint field.
    if let Some(index) = &c.migration_records
        && index.id == id
        && index.principal == principal
        && c.db.prepare_cached(
            "SELECT 1 FROM migration_sessions WHERE migration_id=? AND principal_id=?
             AND fingerprint=? AND state='importing' AND (SELECT data_version FROM pragma_data_version)=?",
        )?.exists(params![id, principal, index.fingerprint, index.data_version])?
    {
        return Ok((index.records.get(item).cloned(), Some(index.data_version)));
    }
    c.migration_records = None;
    let current = session(c, id, principal)?;
    let importing = current.state == "importing";
    if importing {
        // A direct resume may arrive without begin in this process.
        validate(&current.envelope)?;
        c.migration_records = RecordIndex::build(c, id, principal, &current)?;
        if let Some(index) = &c.migration_records {
            return Ok((index.records.get(item).cloned(), Some(index.data_version)));
        }
    }
    // A duplicate receipt can still be read after verification.
    let records = current.envelope["records"]
        .as_array()
        .ok_or_else(|| format_error("Invalid migration record manifest"))?;
    let entry = records.iter().find(|entry| entry["id"] == item);
    Ok((
        entry.map(RecordProof::from_entry).transpose()?,
        importing.then_some(current.data_version),
    ))
}
