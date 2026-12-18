//! Versioned disposable pointer-free cache. SQLite remains the only source of truth.
use axum::body::Bytes;
use huiyu_desktop_protocol::catalog::{
    self as protocol, HEADER_BYTES as HEAD, MAX_ARCHIVE_BYTES as MAX, SnapshotHeader,
};
use rkyv::{Archive, Serialize, rancor::Error, util::AlignedVec};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MIN: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SnapshotDescriptor {
    pub(super) archive_len: u64,
    pub(super) payload_offset: u64,
    pub(super) payload_len: u64,
    pub(super) stamp: [u8; 32],
}
#[derive(Archive, Serialize)]
struct Projection {
    body: Vec<u8>,
}
struct OwnedBody {
    archive: AlignedVec,
    start: usize,
    end: usize,
}
impl AsRef<[u8]> for OwnedBody {
    fn as_ref(&self) -> &[u8] {
        &self.archive[self.start..self.end]
    }
}

fn digest(bytes: &[u8]) -> blake3::Hash {
    let mut hash = blake3::Hasher::new();
    if bytes.len() >= 1024 * 1024 {
        hash.update_rayon(bytes);
    } else {
        hash.update(bytes);
    }
    hash.finalize()
}

fn reparse(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return true;
            }
        }
        meta.file_type().is_symlink()
    })
}
fn location(database: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || matches!(name, "." | "..")
    {
        return None;
    }
    let database = database.canonicalize().ok()?;
    let cache = database.parent()?.join(protocol::CACHE_DIRECTORY);
    let file = cache.join(format!("{name}.rkyv"));
    (!reparse(&cache) && !reparse(&file)).then_some(file)
}

pub(super) fn identity(file: &crate::file_identity::Identity, stamps: &[i64]) -> [u8; 32] {
    let mut hash = blake3::Hasher::new();
    hash.update(&file.dev.to_le_bytes());
    hash.update(&file.ino.to_le_bytes());
    hash.update(&file.links.to_le_bytes());
    for value in stamps {
        hash.update(&value.to_le_bytes());
    }
    *hash.finalize().as_bytes()
}

fn payload_bounds(archive: &AlignedVec) -> Option<(usize, usize)> {
    let snapshot = rkyv::access::<ArchivedProjection, Error>(archive).ok()?;
    let body = snapshot.body.as_slice();
    let start = (body.as_ptr() as usize).checked_sub(archive.as_ptr() as usize)?;
    let end = start.checked_add(body.len())?;
    (end <= archive.len()).then_some((start, end))
}

fn decode(head: &[u8; HEAD], archive: AlignedVec, stamp: &[u8; 32]) -> Option<Bytes> {
    let header = SnapshotHeader::for_stamp(head, stamp)?;
    if header.archive_len != archive.len() as u64 || header.digest != digest(&archive).as_bytes() {
        return None;
    }
    let (start, end) = payload_bounds(&archive)?;
    Some(Bytes::from_owner(OwnedBody {
        archive,
        start,
        end,
    }))
}

pub(super) fn read(database: &Path, name: &str, stamp: &[u8; 32]) -> Option<Bytes> {
    let path = location(database, name)?;
    let mut file = File::open(path).ok()?;
    let mut head = [0; HEAD];
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    file.read_exact(&mut head).ok()?;
    // Avoid allocating a large archive for a stale generation or bogus header.
    let header = SnapshotHeader::for_stamp(&head, stamp)?;
    let width = usize::try_from(header.archive_len).ok()?;
    if !(MIN..=MAX).contains(&width) || file.metadata().ok()?.len() != (HEAD + width) as u64 {
        return None;
    }
    let mut data = AlignedVec::new();
    data.resize(width, 0);
    file.read_exact(&mut data).ok()?;
    decode(&head, data, stamp)
}

pub(super) fn inspect(database: &Path, name: &str, stamp: &[u8; 32]) -> Option<SnapshotDescriptor> {
    let path = location(database, name)?;
    let mut file = File::open(path).ok()?;
    let mut head = [0; HEAD];
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    file.read_exact(&mut head).ok()?;
    let header = SnapshotHeader::for_stamp(&head, stamp)?;
    let width = usize::try_from(header.archive_len).ok()?;
    if !(MIN..=MAX).contains(&width) || file.metadata().ok()?.len() != (HEAD + width) as u64 {
        return None;
    }
    let mut data = AlignedVec::new();
    data.resize(width, 0);
    file.read_exact(&mut data).ok()?;
    if header.digest != digest(&data).as_bytes() {
        return None;
    }
    let (start, end) = payload_bounds(&data)?;
    Some(SnapshotDescriptor {
        archive_len: data.len() as u64,
        payload_offset: start as u64,
        payload_len: (end - start) as u64,
        stamp: *stamp,
    })
}

pub(super) fn write_described(
    database: &Path,
    name: &str,
    stamp: &[u8; 32],
    body: &[u8],
) -> Option<SnapshotDescriptor> {
    if !(MIN..MAX).contains(&body.len()) {
        return None;
    }
    let archive = rkyv::to_bytes::<Error>(&Projection {
        body: body.to_vec(),
    })
    .ok()?;
    if archive.len() > MAX {
        return None;
    }
    let (start, end) = payload_bounds(&archive)?;
    let path = location(database, name)?;
    let parent = path.parent()?;
    fs::create_dir_all(parent).ok()?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).ok()?;
    temp.write_all(&protocol::encode_header(
        archive.len() as u64,
        stamp,
        digest(&archive).as_bytes(),
    ))
    .ok()?;
    temp.write_all(&archive).ok()?;
    let path = location(database, name)?;
    temp.persist(path).ok()?;
    Some(SnapshotDescriptor {
        archive_len: archive.len() as u64,
        payload_offset: start as u64,
        payload_len: (end - start) as u64,
        stamp: *stamp,
    })
}

pub(super) fn write(database: &Path, name: &str, stamp: &[u8; 32], body: &[u8]) -> Option<()> {
    write_described(database, name, stamp, body).map(|_| ())
}
