use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
};

#[derive(Clone)]
pub(super) struct CopyReceipt {
    pub(super) bytes: u64,
    pub(super) sha256: String,
    pub(super) mime: Option<String>,
    pub(super) identity: crate::file_identity::FileId,
    pub(super) version: crate::file_identity::Version,
}

pub(super) fn sync_media_dirs(
    root: &Path,
    dirs: impl IntoIterator<Item = PathBuf>,
) -> Result<()> {
    let unique: HashSet<PathBuf> = dirs.into_iter().collect();
    if unique.is_empty() {
        return Ok(());
    }
    for dir in unique {
        schema::sync_dir(&dir)?;
    }
    for ancestor in ["media/objects", "media"] {
        let dir = root.join(ancestor);
        if dir.is_dir() {
            schema::sync_dir(&dir)?;
        }
    }
    Ok(())
}
pub(super) fn read_json(directory: &Path, name: &str) -> Result<Value> {
    let path = schema::safe(directory, name)?;
    if !fs::metadata(&path)?.is_file() {
        return Err(invalid_backup("Backup metadata is not a regular file"));
    }
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
pub(super) fn marker(directory: &Path, name: &str, value: &Value) -> Result<()> {
    let target = schema::safe(directory, name)?;
    if target.exists() {
        if read_json(directory, name)? == *value {
            return Ok(());
        }
        return Err(invalid_backup(
            "Workspace completion marker already exists with different content",
        ));
    }
    let pending = schema::safe(
        directory,
        format!("{name}.{}.pending", uuid::Uuid::new_v4()),
    )?;
    schema::write_new(&pending, value)?;
    fs::rename(pending, target)?;
    schema::sync_dir(directory)
}
pub(super) fn prepare_directory(c: &Files, relative: &str, identity: &str) -> Result<PathBuf> {
    let directory = schema::safe(&c.root, relative)?;
    fs::create_dir_all(directory.parent().unwrap())?;
    if directory.exists() {
        let marker = schema::safe(&directory, "incomplete.json")?;
        let recorded: Value = if marker.exists() {
            read_json(&directory, "incomplete.json")?
        } else {
            Value::Null
        };
        if (recorded["identity"] != identity || recorded["workspaceId"] != c.workspace_id)
            && fs::read_dir(&directory)?.next().is_some()
        {
            return Err(invalid_backup(
                "Incomplete backup directory ownership could not be verified",
            ));
        }
        // A matching incomplete marker owns resumable files. Validate the subtree
        // but retain completed objects and partial bytes across cancellation/restart.
        check_tree(c, &directory)?;
        if recorded["identity"] == identity && recorded["workspaceId"] == c.workspace_id {
            return Ok(directory);
        }
    } else {
        fs::create_dir(&directory)?;
    }
    schema::write_new(
        &directory.join("incomplete.json"),
        &json!({"identity":identity,"workspaceId":c.workspace_id}),
    )?;
    Ok(directory)
}
fn check_tree(c: &Files, directory: &Path) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        c.check_cancel()?;
        let entry = entry?;
        let file = schema::safe(directory, entry.file_name())?;
        if entry.file_type()?.is_dir() {
            check_tree(c, &file)?;
        }
    }
    Ok(())
}
pub(super) fn digest_file(c: &Files, file: &Path) -> Result<Value> {
    let (bytes, sha256, _) = media::hash_file_checked(&c.root, file, || c.check_cancel())?;
    Ok(json!({"bytes":bytes,"sha256":sha256}))
}
// Returns None when an already completed target was reused without reading the source.
// Callers sync unique parent directories once at batch end rather than per file.
pub(super) fn copy(
    c: &Files,
    source: &Path,
    target: &Path,
    relative: &str,
    expected: &Value,
) -> Result<Option<CopyReceipt>> {
    let from = schema::safe(source, relative)?;
    let to = schema::safe(target, relative)?;
    let source = fs::metadata(&from)?;
    let expected_bytes = expected["bytes"]
        .as_u64()
        .ok_or_else(|| invalid_backup("Missing expected backup file size"))?;
    let expected_sha256 = expected["sha256"]
        .as_str()
        .ok_or_else(|| invalid_backup("Missing expected backup file hash"))?;
    let expected_mime = expected["mime"].as_str();
    if !source.is_file() || source.len() != expected_bytes {
        return Err(invalid_backup("Backup source size or file type mismatch"));
    }
    fs::create_dir_all(to.parent().unwrap())?;
    if to.exists() {
        let (actual_bytes, actual_sha256, actual_mime) =
            media::hash_file_checked(&c.root, &to, || c.check_cancel())?;
        if actual_bytes == expected_bytes
            && actual_sha256 == expected_sha256
            && expected_mime.is_none_or(|mime| actual_mime.as_deref() == Some(mime))
        {
            return Ok(None);
        }
        return Err(invalid_backup(
            "Existing completed backup file differs from the snapshot",
        ));
    }
    let pending = schema::safe(target, format!("{relative}.copying"))?;
    let mut input = File::open(from)?;
    let opened = input.metadata()?;
    if !opened.is_file() || opened.len() != expected_bytes {
        return Err(invalid_backup("Backup source size or file type mismatch"));
    }
    let mut output = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&pending)?;
    let mut buffer = vec![0; media::CHUNK];
    let mut hash = Sha256::new();
    let mut header = [0u8; 4096];
    let mut header_len = 0usize;
    let mut mime_checked = false;
    let mut bytes = 0u64;
    let mut retained = output.metadata()?.len();
    if retained > expected_bytes {
        output.set_len(0)?;
        retained = 0;
    }
    let mut previous = vec![0; media::CHUNK];
    while bytes < retained {
        c.check_cancel()?;
        let count = ((retained - bytes) as usize).min(buffer.len());
        if input.read_exact(&mut buffer[..count]).is_err()
            || output.read_exact(&mut previous[..count]).is_err()
            || buffer[..count] != previous[..count]
        {
            output.set_len(0)?;
            output.seek(SeekFrom::Start(0))?;
            input.seek(SeekFrom::Start(0))?;
            bytes = 0;
            header_len = 0;
            mime_checked = false;
            hash = Sha256::new();
            break;
        }
        if header_len < header.len() {
            let take = (header.len() - header_len).min(count);
            header[header_len..header_len + take].copy_from_slice(&buffer[..take]);
            header_len += take;
        }
        hash.update(&buffer[..count]);
        bytes += count as u64;
        if !mime_checked
            && let Some(mime) = expected_mime
            && (header_len == header.len() || bytes == expected_bytes)
        {
            if media::detected_mime(&header[..header_len]) != Some(mime) {
                return Err(invalid_backup("Backup file media type mismatch"));
            }
            mime_checked = true;
        }
        c.progress("resuming-file", bytes, expected_bytes);
    }
    loop {
        c.check_cancel()?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if count as u64 > expected_bytes.saturating_sub(bytes) {
            return Err(invalid_backup("Backup source grew during copy"));
        }
        if header_len < header.len() {
            let take = (header.len() - header_len).min(count);
            header[header_len..header_len + take].copy_from_slice(&buffer[..take]);
            header_len += take;
        }
        output.write_all(&buffer[..count])?;
        hash.update(&buffer[..count]);
        bytes += count as u64;
        if !mime_checked
            && let Some(mime) = expected_mime
            && (header_len == header.len() || bytes == expected_bytes)
        {
            if media::detected_mime(&header[..header_len]) != Some(mime) {
                return Err(invalid_backup("Backup file media type mismatch"));
            }
            mime_checked = true;
        }
        c.progress("copying-file", bytes, expected_bytes);
    }
    output.sync_all()?;
    c.check_cancel()?;
    let detected = if header_len > 0 {
        media::detected_mime(&header[..header_len])
    } else {
        None
    };
    let sha256 = hex::encode(hash.finalize());
    // Check the bytes actually copied, including changes to the source during
    // the copy. Every caller verifies the destination snapshot before publishing.
    if bytes != expected_bytes
        || sha256 != expected_sha256
        || expected_mime.is_some_and(|mime| detected != Some(mime))
    {
        return Err(invalid_backup(
            "Backup file hash, size, or media type mismatch",
        ));
    }
    let identity = crate::file_identity::file(&output)?;
    // Keep the output handle open across rename so `Version` captures any
    // filesystem ctime/ChangeTime update from the rename on the exact same file.
    fs::rename(&pending, &to)?;
    if crate::file_identity::file(&output)? != identity {
        return Err(invalid_backup(
            "Backup file identity changed during rename",
        ));
    }
    let version = crate::file_identity::Version::of(&output)?;
    drop(output);
    Ok(Some(CopyReceipt {
        bytes,
        sha256,
        mime: detected.map(str::to_owned),
        identity,
        version,
    }))
}
