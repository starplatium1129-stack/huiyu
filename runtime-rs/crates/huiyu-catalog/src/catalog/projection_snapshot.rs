//! Versioned disposable pointer-free cache. SQLite remains the only source of truth.
use axum::body::Bytes;
use rkyv::{Archive, Serialize, rancor::Error, util::AlignedVec};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAGIC: &[u8; 8] = b"HYPJ0001";
pub(super) const HEAD: usize = 80; // aligned start for rkyv data
const MIN: usize = 64 * 1024;
const MAX: usize = 16 * 1024 * 1024;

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
    let cache = database.parent()?.join("catalog-derived-v1");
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

fn header(stamp: &[u8; 32], data: &[u8]) -> [u8; HEAD] {
    let mut head = [0; HEAD];
    head[..8].copy_from_slice(MAGIC);
    head[8..16].copy_from_slice(&(data.len() as u64).to_le_bytes());
    head[16..48].copy_from_slice(stamp);
    head[48..].copy_from_slice(digest(data).as_bytes());
    head
}
fn payload_bounds(archive: &AlignedVec) -> Option<(usize, usize)> {
    let snapshot = rkyv::access::<ArchivedProjection, Error>(archive).ok()?;
    let body = snapshot.body.as_slice();
    let start = (body.as_ptr() as usize).checked_sub(archive.as_ptr() as usize)?;
    let end = start.checked_add(body.len())?;
    (end <= archive.len()).then_some((start, end))
}

fn decode(head: &[u8; HEAD], archive: AlignedVec, stamp: &[u8; 32]) -> Option<Bytes> {
    if &head[..8] != MAGIC
        || &head[16..48] != stamp
        || u64::from_le_bytes(head[8..16].try_into().ok()?) != archive.len() as u64
        || &head[48..] != digest(&archive).as_bytes()
    {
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
    if &head[..8] != MAGIC || &head[16..48] != stamp {
        return None;
    }
    let width = usize::try_from(u64::from_le_bytes(head[8..16].try_into().ok()?)).ok()?;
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
    if &head[..8] != MAGIC || &head[16..48] != stamp {
        return None;
    }
    let width = usize::try_from(u64::from_le_bytes(head[8..16].try_into().ok()?)).ok()?;
    if !(MIN..=MAX).contains(&width) || file.metadata().ok()?.len() != (HEAD + width) as u64 {
        return None;
    }
    let mut data = AlignedVec::new();
    data.resize(width, 0);
    file.read_exact(&mut data).ok()?;
    if &head[48..] != digest(&data).as_bytes() {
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
    temp.write_all(&header(stamp, &archive)).ok()?;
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "run explicitly for local timing"]
    fn snapshot_microbenchmark() {
        use std::time::Instant;
        let rows = (0..14000).map(|i| serde_json::json!({"id":i,"category":"background","character":"nene","rating":"all","series":"daily-campus"})).collect::<Vec<_>>();
        let body = serde_json::to_vec(&rows).unwrap();
        let folder = tempfile::tempdir().unwrap();
        let db = folder.path().join("catalog.sqlite");
        File::create(&db).unwrap();
        let stamp = [3;32];
        write(&db,"projected.json",&stamp,&body).unwrap();
        let started = Instant::now();
        for _ in 0..30 {
            let parsed: serde_json::Value = serde_json::from_slice(std::hint::black_box(&body)).unwrap();
            assert_eq!(parsed.as_array().unwrap().len(), rows.len());
            std::hint::black_box(parsed);
        }
        let json = started.elapsed();
        let started = Instant::now();
        for _ in 0..30 {
            let mapped = read(&db,"projected.json",&stamp).unwrap();
            assert_eq!(mapped.len(),body.len());
            std::hint::black_box(mapped);
        }
        eprintln!("30 synthetic projections of {} bytes: JSON parse {:?}, validated archive read {:?}",body.len(),json,started.elapsed());
        let data = vec![23_u8; 64 * 1024 * 1024];
        let check = blake3::hash(&data);
        assert_eq!(check,digest(&data));
        let compare = |parallel| {
            let started = Instant::now();
            for _ in 0..12 {
                let actual = if parallel { digest(std::hint::black_box(&data)) } else { blake3::hash(std::hint::black_box(&data)) };
                assert_eq!(actual,check);
            }
            started.elapsed()
        };
        eprintln!("12 x 64 MiB BLAKE3: serial {:?}, rayon {:?}",compare(false),compare(true));
    }

    #[test]
    fn projection_cache_rejects_corruption_and_obsolete_generations() {
        let folder = tempfile::tempdir().unwrap();
        let db = folder.path().join("catalog.sqlite");
        File::create(&db).unwrap();
        let content = vec![9; MIN];
        let stamp = [3; 32];
        write(&db, "projected.json", &stamp, &content).unwrap();
        assert_eq!(
            read(&db, "projected.json", &stamp).unwrap().as_ref(),
            content
        );
        let desc = inspect(&db, "projected.json", &stamp).unwrap();
        assert_eq!(desc.payload_len, content.len() as u64);
        assert_eq!(desc.stamp, stamp);
        let raw_file = fs::read(location(&db, "projected.json").unwrap()).unwrap();
        let start = HEAD + desc.payload_offset as usize;
        assert_eq!(&raw_file[start..start + desc.payload_len as usize], content.as_slice());
        assert!(read(&db, "projected.json", &[2; 32]).is_none());
        assert!(location(&db, "../bad").is_none());
        let path = location(&db, "projected.json").unwrap();
        let mut bytes = fs::read(&path).unwrap();
        bytes[HEAD + 14] ^= 1;
        fs::write(path, bytes).unwrap();
        assert!(read(&db, "projected.json", &stamp).is_none());
    }
}
