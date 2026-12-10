use super::*;
const FORMAT: &str = "huiyu-chat-archive-chunks-v1";

pub(in crate::storage) fn decode(db: &Connection, value: Value) -> Result<Value> {
    if value["storageFormat"] != FORMAT {
        return Ok(value);
    }
    let value = manifest(db, &value)?;
    let branches = value["archived"]
        .as_object()
        .ok_or_else(|| invalid("Invalid archive chunk manifest"))?;
    let mut uses = HashMap::new();
    for groups in branches.values() {
        for chunks in groups
            .as_array()
            .ok_or_else(|| invalid("Invalid archive groups"))?
        {
            for hash in chunks
                .as_array()
                .ok_or_else(|| invalid("Invalid archive chunks"))?
            {
                let hash = hash
                    .as_str()
                    .filter(|hash| media::valid_hash(hash))
                    .ok_or_else(|| invalid("Invalid archive chunk digest"))?;
                *uses.entry(hash).or_insert(0usize) += 1;
            }
        }
    }
    let hashes: Vec<_> = uses.keys().copied().collect();
    let mut chunk_map = fetch_chunks(db, &hashes)?;
    let mut archived = serde_json::Map::new();
    for (id, groups) in branches {
        let mut messages = Vec::new();
        for chunks in groups
            .as_array()
            .ok_or_else(|| invalid("Invalid archive groups"))?
        {
            let text = join_cached(&mut chunk_map, &mut uses, chunks)?;
            let Value::Array(mut group) = serde_json::from_str(&text)? else {
                return Err(invalid("Invalid archive messages"));
            };
            messages.append(&mut group);
        }
        archived.insert(id.clone(), Value::Array(messages));
    }
    // Move the decoded tree rather than serializing it into another Value.
    let mut result = json!({"version":value["version"],"archived":null,"revisions":value["revisions"]});
    result["archived"] = Value::Object(archived);
    Ok(result)
}
fn fetch_chunks(db: &Connection, hashes: &[&str]) -> Result<HashMap<String, String>> {
    let mut map = HashMap::with_capacity(hashes.len());
    if hashes.is_empty() {
        return Ok(map);
    }
    let mut lookup = db.prepare_cached(
        "SELECT hash, body FROM profile_archive_chunks WHERE hash IN (SELECT value FROM json_each(?1))",
    )?;
    for chunk in hashes.chunks(4096) {
        let mut rows = lookup.query([serde_json::to_string(chunk)?])?;
        while let Some(row) = rows.next()? {
            let hash: String = row.get(0)?;
            let data: String = row.get(1)?;
            if canonical::digest(data.as_bytes()) != hash {
                return Err(invalid("Chat archive chunk digest mismatch"));
            }
            map.insert(hash, data);
        }
    }
    Ok(map)
}
fn join_cached(
    chunks_map: &mut HashMap<String, String>,
    uses: &mut HashMap<&str, usize>,
    chunks: &Value,
) -> Result<String> {
    let mut text = String::new();
    let missing = || {
        conflict(
            "ARCHIVE_CHUNK_MISSING",
            "Chat archive chunk is missing; retry the save",
        )
    };
    for hash in chunks
        .as_array()
        .ok_or_else(|| invalid("Invalid archive chunks"))?
    {
        let hash = hash
            .as_str()
            .filter(|hash| media::valid_hash(hash))
            .ok_or_else(|| invalid("Invalid archive chunk digest"))?;
        let remaining = uses.get_mut(hash).ok_or_else(missing)?;
        *remaining -= 1;
        // Most hashes belong to one group. Drop their raw bytes after the
        // final use, or move the first piece straight into this group's JSON.
        if *remaining == 0 {
            let data = chunks_map.remove(hash).ok_or_else(missing)?;
            if text.is_empty() {
                text = data;
            } else {
                text.push_str(&data);
            }
        } else {
            text.push_str(chunks_map.get(hash).ok_or_else(missing)?);
        }
    }
    Ok(text)
}
fn join(lookup: &mut rusqlite::CachedStatement<'_>, chunks: &Value) -> Result<String> {
    let mut text = String::new();
    for hash in chunks
        .as_array()
        .ok_or_else(|| invalid("Invalid archive chunks"))?
    {
        let hash = hash
            .as_str()
            .filter(|hash| media::valid_hash(hash))
            .ok_or_else(|| invalid("Invalid archive chunk digest"))?;
        let data: String = lookup
            .query_row([hash], |row| row.get(0))
            .optional()?
            .ok_or_else(|| {
                conflict(
                    "ARCHIVE_CHUNK_MISSING",
                    "Chat archive chunk is missing; retry the save",
                )
            })?;
        if canonical::digest(data.as_bytes()) != hash {
            return Err(invalid("Chat archive chunk digest mismatch"));
        }
        text.push_str(&data);
    }
    Ok(text)
}
fn manifest(db: &Connection, value: &Value) -> Result<Value> {
    let mut lookup = db.prepare_cached("SELECT body FROM profile_archive_chunks WHERE hash=?")?;
    Ok(serde_json::from_str(&join(
        &mut lookup,
        &value["manifest"],
    )?)?)
}

pub(super) fn execute(c: &mut Context, command: &Value) -> Result<Value> {
    if command["expectedReset"] != reset(c)? {
        return Err(conflict(
            "PROFILE_RESET_CONFLICT",
            "Chat was reset in another window",
        ));
    }
    c.transaction(|c| {
        if command["kind"] == "profile.archiveMissing" {
            let hashes = command["hashes"].as_array().ok_or_else(|| invalid("Invalid archive chunk list"))?;
            if hashes.len() > 1000 { return Err(invalid("Too many archive chunks")); }
            let mut missing = Vec::new();
            let mut touch = c.db.prepare_cached("UPDATE profile_archive_chunks SET touched=? WHERE hash=?")?;
            for hash in hashes {
                c.check_cancel()?;
                let hash = hash.as_str().filter(|hash| media::valid_hash(hash)).ok_or_else(|| invalid("Invalid archive chunk digest"))?;
                // Pin retained chunks during a multi-request save. Concurrent commits
                // may collect only old, unreferenced uploads.
                if touch.execute(params![now(),hash])? == 0 { missing.push(hash); }
            }
            Ok(json!(missing))
        } else {
            let hash = string(command,"hash")?;
            let data = string(command,"data")?;
            if data.len() > 384 * 1024 || !media::valid_hash(hash) || canonical::digest(data.as_bytes()) != hash {
                return Err(invalid("Invalid archive chunk bytes or digest"));
            }
            c.db.execute("INSERT INTO profile_archive_chunks VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET touched=excluded.touched",params![hash,data,now()])?;
            Ok(json!({"hash":hash}))
        }
    })
}

pub(super) fn collect(c: &Context, manifest: &Value) -> Result<()> {
    let mut retained = std::collections::HashSet::new();
    if manifest["storageFormat"] == FORMAT {
        for hash in manifest["manifest"]
            .as_array()
            .ok_or_else(|| invalid("Invalid archive manifest chunks"))?
        {
            retained.insert(
                hash.as_str()
                    .ok_or_else(|| invalid("Invalid archive hash"))?
                    .to_owned(),
            );
        }
        let decoded = self::manifest(&c.db, manifest)?;
        for groups in decoded["archived"]
            .as_object()
            .ok_or_else(|| invalid("Invalid archive manifest"))?
            .values()
        {
            for chunks in groups
                .as_array()
                .ok_or_else(|| invalid("Invalid archive groups"))?
            {
                for hash in chunks
                    .as_array()
                    .ok_or_else(|| invalid("Invalid archive chunks"))?
                {
                    retained.insert(
                        hash.as_str()
                            .ok_or_else(|| invalid("Invalid archive hash"))?
                            .to_owned(),
                    );
                }
            }
        }
    }
    let old =
        c.db.prepare("SELECT hash FROM profile_archive_chunks WHERE touched<?")?
            .query_map([now() - 24 * 60 * 60 * 1000], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut delete =
        c.db.prepare_cached("DELETE FROM profile_archive_chunks WHERE hash=?")?;
    for hash in old {
        c.check_cancel()?;
        if !retained.contains(&hash) {
            delete.execute([hash])?;
        }
    }
    Ok(())
}
