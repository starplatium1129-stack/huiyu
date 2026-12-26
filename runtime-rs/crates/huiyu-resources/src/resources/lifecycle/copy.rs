use super::*;
use crate::resources::manifest::Entry;
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    io::{Read, Write},
    path::Path,
};
pub(in crate::resources) fn entry(
    op: &Operation,
    source_root: &Path,
    tree: &Path,
    parts: &Path,
    entry: &Entry,
) -> Result<()> {
    cancelled(&op.cancel)?;
    let target = fs::child(tree, &entry.path)?;
    if fs::file_matches(&target, entry, &op.cancel)? {
        return op.event("copy-reused", json!({"path":entry.path}));
    }
    fs::space(&op.ctx.store, entry.bytes.saturating_add(65536))?;
    let source = fs::child(source_root, &entry.path)?;
    let stat = fs::safe_below_root(source_root, &entry.path, false, false)?
        .ok_or_else(|| Error::new("CONTENT_INVALID", "Source file missing"))?
        .1;
    if !stat.is_file() || stat.len() != entry.bytes {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Source size changed before copy",
        ));
    }
    let mut input = fs::open_checked(&source, entry.bytes, false, &stat)?;
    fs::ensure(target.parent().unwrap())?;
    fs::ensure(parts)?;
    let partial = parts.join(format!("{}.part", crate::resources::digest(&entry.path)));
    fs::remove(&partial)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Block external writers while streaming and hashing into the staging partial file.
        options.share_mode(0x1 | 0x4);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(&partial)?;
    let partial_id = crate::file_identity::opened(&output)?;
    let mut hash = Sha256::new();
    let mut bytes = vec![0; entry.bytes.saturating_add(1).min(512 * 1024) as usize];
    let mut total = 0_u64;
    loop {
        cancelled(&op.cancel)?;
        let count = input.read(&mut bytes)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > entry.bytes {
            return Err(Error::new("CONTENT_INVALID", "Source grew during copy"));
        }
        hash.update(&bytes[..count]);
        output.write_all(&bytes[..count])?;
        op.event(
            "copy-progress",
            json!({"path":entry.path,"bytes":total,"total":entry.bytes}),
        )?;
    }
    if total != entry.bytes || hex::encode(hash.finalize()) != entry.sha256 {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Copied bytes differ from approved manifest",
        ));
    }
    output.flush()?;
    if crate::file_identity::opened(&output)? != partial_id
        || output.metadata()?.len() != entry.bytes
    {
        return Err(Error::new("CONTENT_INVALID", "Copied output changed during write"));
    }
    drop(output);
    drop(input);
    fs::remove(&target)?;
    std::fs::rename(partial, &target)?;
    op.event("copied", json!({"path":entry.path}))
}
