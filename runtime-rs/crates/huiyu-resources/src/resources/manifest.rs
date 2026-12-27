use super::{Error, Result, Value, fs, number};
use rayon::prelude::*;
use serde::Serializer as _;
use serde::ser::SerializeStruct as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, BufWriter, Write},
    path::Path,
    time::UNIX_EPOCH,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct VerifiedFile {
    pub id: crate::file_identity::FileId,
    pub version: crate::file_identity::Version,
    pub bytes: u64,
    pub mtime_ns: i128,
    pub sha256: String,
}

impl VerifiedFile {
    pub(super) fn of(file: &File, sha256: String) -> Result<Self> {
        let id = crate::file_identity::file(file)?;
        if id.links != 1 {
            return Err(Error::new("UNSAFE_LINK", "Hardlink rejected"));
        }
        let version = crate::file_identity::Version::of(file)?;
        let metadata = file.metadata()?;
        let modified = metadata.modified()?;
        let mtime_ns = match modified.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_nanos() as i128,
            Err(e) => -(e.duration().as_nanos() as i128),
        };
        Ok(Self {
            id,
            version,
            bytes: metadata.len(),
            mtime_ns,
            sha256,
        })
    }

    /// Moving a verified file or its parent directory can advance its change time
    /// on publication while preserving volume/file index, link count, size, and mtime.
    pub(super) fn same_after_rename(&self, other: &Self) -> bool {
        self.id.volume == other.id.volume
            && self.id.index == other.id.index
            && self.id.links == 1
            && other.id.links == 1
            && self.bytes == other.bytes
            && self.mtime_ns == other.mtime_ns
            && self.sha256 == other.sha256
    }

    #[cfg(test)]
    pub(super) fn same_exact(&self, other: &Self) -> bool {
        self.same_after_rename(other) && self.version == other.version
    }
}

#[derive(Clone, Default)]
pub(super) struct VerifiedTree {
    pub entries: HashMap<String, VerifiedFile>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Entry {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}
#[derive(Debug)]
pub(super) struct Manifest {
    pub entries: Vec<Entry>,
}
struct IdentityFormatter;
impl serde_json::ser::Formatter for IdentityFormatter {
    fn write_u64<W: Write + ?Sized>(&mut self, writer: &mut W, value: u64) -> io::Result<()> {
        // Preserve canonical JSON's ECMAScript number normalization, including
        // entries deserialized directly with values above the safe integer range.
        writer.write_all(ryu_js::Buffer::new().format(value as f64).as_bytes())
    }
}
fn excluded(path: &str) -> bool {
    ["assets/character-references", "assets/live2d-candidates"]
        .iter()
        .any(|prefix| {
            path == *prefix
                || path
                    .strip_prefix(prefix)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
}
impl Manifest {
    pub fn parse(value: &Value) -> Result<Self> {
        if value["schemaVersion"] != 1
            || value
                .get("unverified")
                .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(Error::new(
                "MANIFEST_INVALID",
                "Manifest structure invalid or unverified",
            ));
        }
        let items = value["entries"]
            .as_array()
            .ok_or_else(|| Error::new("MANIFEST_INVALID", "Entries must be an array"))?;
        Self::from_fields(items.iter().map(|item| {
            (
                item["path"].as_str(),
                number(&item["bytes"]),
                item["sha256"].as_str(),
            )
        }))
    }
    pub(super) fn from_fields<'a>(
        items: impl IntoIterator<Item = (Option<&'a str>, Option<u64>, Option<&'a str>)>,
    ) -> Result<Self> {
        let mut entries = Vec::new();
        let mut identities = HashSet::new();
        let mut total = 0_u64;
        for (path, bytes, hash) in items {
            let path = path.ok_or_else(|| Error::new("MANIFEST_INVALID", "Missing path"))?;
            let bytes = bytes.ok_or_else(|| {
                Error::new(
                    "MANIFEST_INVALID",
                    "Byte length must be safe nonnegative integer",
                )
            })?;
            let hash = hash.unwrap_or("").to_lowercase();
            if !super::hash(&hash) {
                return Err(Error::new("MANIFEST_INVALID", "Invalid SHA256"));
            }
            let decoded: Cow<'_, [u8]> = percent_encoding::percent_decode_str(path).into();
            let lowered = path.to_lowercase();
            let platform_path = if cfg!(windows) {
                lowered.as_str()
            } else {
                path
            };
            if !path.starts_with("assets/")
                || path
                    .chars()
                    .any(|c| c <= '\u{1f}' || c == '\u{7f}' || "\\:".contains(c))
                || path
                    .split('/')
                    .any(|part| part.is_empty() || part == "." || part == "..")
                || excluded(platform_path)
                || decoded
                    .iter()
                    .any(|byte| *byte <= 31 || *byte == 127 || b"\\:".contains(byte))
                || decoded.split(|byte| *byte == b'/').count() != path.split('/').count()
                || decoded
                    .split(|byte| *byte == b'/')
                    .any(|part| part == b"." || part == b".." || part.is_empty())
            {
                return Err(Error::new(
                    "MANIFEST_INVALID",
                    "Manifest path outside resource domain",
                ));
            }
            fs::relative(path)?;
            if excluded(&lowered) {
                return Err(Error::new("UNSAFE_PATH", "Excluded resource domain"));
            }
            let extension = path.rsplit('.').next().unwrap_or("");
            if [
                "exe", "dll", "com", "bat", "cmd", "ps1", "psm1", "sh", "bash", "msi", "msp",
                "scr", "vbs", "vbe", "hta", "js", "mjs", "cjs", "html", "htm", "wasm",
            ]
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate))
            {
                return Err(Error::new(
                    "EXECUTABLE_REJECTED",
                    "Executable resource rejected",
                ));
            }
            if !identities.insert(lowered) {
                return Err(Error::new(
                    "MANIFEST_INVALID",
                    "Case insensitive duplicate path",
                ));
            }
            total = total
                .checked_add(bytes)
                .filter(|total| *total <= 9_007_199_254_740_991)
                .ok_or_else(|| Error::new("SIZE_INVALID", "Byte total exceeds safe integer"))?;
            entries.push(Entry {
                path: path.into(),
                bytes,
                sha256: hash,
            });
        }
        for identity in &identities {
            let mut current = identity.as_str();
            while let Some((parent, _)) = current.rsplit_once('/') {
                if identities.contains(parent) {
                    return Err(Error::new(
                        "MANIFEST_INVALID",
                        "File also used as directory",
                    ));
                }
                current = parent;
            }
        }
        Ok(Self { entries })
    }
    pub fn encoded(&self) -> Vec<u8> {
        let mut body = Vec::new();
        let mut serializer = serde_json::Serializer::with_formatter(&mut body, IdentityFormatter);
        let mut value = serializer
            .serialize_struct("Manifest", 4)
            .expect("Manifest serialization is infallible");
        value
            .serialize_field("schemaVersion", &1_u8)
            .expect("Manifest serialization is infallible");
        value
            .serialize_field("kind", "resource-manifest")
            .expect("Manifest serialization is infallible");
        value
            .serialize_field("entries", &self.entries)
            .expect("Manifest serialization is infallible");
        value
            .serialize_field("unverified", &[] as &[Value])
            .expect("Manifest serialization is infallible");
        value.end().expect("Manifest serialization is infallible");
        body
    }
    pub fn identity(&self) -> String {
        let mut entries = self.entries.iter().collect::<Vec<_>>();
        entries.sort_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
        let mut output = BufWriter::with_capacity(8 * 1024, Sha256::new());
        serde_json::Serializer::with_formatter(&mut output, IdentityFormatter)
            .collect_seq(
                entries
                    .into_iter()
                    .map(|entry| (&entry.path, entry.bytes, &entry.sha256)),
            )
            .expect("Manifest identity serialization is infallible");
        output.flush().expect("Hash writer is infallible");
        hex::encode(output.into_inner().unwrap().finalize())
    }
    pub fn bytes(&self) -> u64 {
        self.entries.iter().map(|entry| entry.bytes).sum()
    }
}
pub(super) fn verify(
    root: &Path,
    manifest: &Manifest,
    metadata: &[&str],
    cancel: &CancellationToken,
) -> Result<()> {
    verify_with_receipt(root, manifest, metadata, None, cancel).map(|_| ())
}

pub(super) fn verify_with_receipt(
    root: &Path,
    manifest: &Manifest,
    metadata: &[&str],
    receipt: Option<&VerifiedTree>,
    cancel: &CancellationToken,
) -> Result<VerifiedTree> {
    if !fs::safe(root, false, false)?.unwrap().is_dir() {
        return Err(Error::new("UNSAFE_PATH", "Resource root is not directory"));
    }
    let metadata_set = metadata.iter().copied().collect::<HashSet<_>>();
    let declared = manifest
        .entries
        .iter()
        .map(|entry| entry.path.as_str())
        .chain(metadata.iter().copied())
        .collect::<HashSet<_>>();
    let mut directories = HashSet::from(["assets"]);
    for file in &declared {
        let mut current = *file;
        while let Some((parent, _)) = current.rsplit_once('/') {
            directories.insert(parent);
            current = parent;
        }
    }
    fn visit<'a>(
        root: &Path,
        dir: &Path,
        declared: &HashSet<&'a str>,
        metadata_set: &HashSet<&str>,
        directories: &HashSet<&str>,
        seen: &mut HashSet<&'a str>,
        cancel: &CancellationToken,
    ) -> Result<()> {
        for item in std::fs::read_dir(dir)? {
            super::config::cancelled(cancel)?;
            let file = item?.path();
            let relative = file
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            fs::relative(&relative)?;
            let is_metadata = metadata_set.contains(relative.as_str());
            let stat = fs::safe_entry_under_verified_dir(&file, is_metadata)?;
            if stat.is_dir() {
                if !directories.contains(relative.as_str()) {
                    return Err(Error::new("UNLISTED_FILE", "Undeclared directory"));
                }
                visit(root, &file, declared, metadata_set, directories, seen, cancel)?;
            } else {
                let Some(&name) = declared.get(relative.as_str()) else {
                    return Err(Error::new("UNLISTED_FILE", "Undeclared file"));
                };
                seen.insert(name);
            }
        }
        Ok(())
    }
    let mut seen = HashSet::new();
    visit(
        root,
        root,
        &declared,
        &metadata_set,
        &directories,
        &mut seen,
        cancel,
    )?;
    if seen.len() != declared.len() {
        return Err(Error::new("CONTENT_INVALID", "Resource tree incomplete"));
    }
    drop((seen, directories, declared, metadata_set));

    let verified_entries: HashMap<String, VerifiedFile> = manifest
        .entries
        .par_iter()
        .map(|entry| -> Result<(String, VerifiedFile)> {
            super::config::cancelled(cancel)?;
            let Some((target, stat)) = fs::safe_below_root(root, &entry.path, true, false)? else {
                return Err(Error::new(
                    "CONTENT_INVALID",
                    "Resource bytes failed verification",
                ));
            };
            if !stat.is_file() {
                return Err(Error::new("UNSAFE_FILE", "Expected ordinary resource file"));
            }
            if stat.len() != entry.bytes {
                return Err(Error::new(
                    "CONTENT_INVALID",
                    "Resource bytes failed verification",
                ));
            }
            let mut file =
                fs::open_checked_below_root(root, &entry.path, &target, entry.bytes, false, &stat)?;
            let current = VerifiedFile::of(&file, entry.sha256.clone())?;
            let receipt_matched = receipt
                .and_then(|tree| tree.entries.get(&entry.path))
                .is_some_and(|prev| prev.same_after_rename(&current));
            if !receipt_matched && !fs::verify_opened_sha256(&mut file, entry, cancel)? {
                return Err(Error::new(
                    "CONTENT_INVALID",
                    "Resource bytes failed verification",
                ));
            }
            Ok((entry.path.clone(), current))
        })
        .collect::<Result<HashMap<_, _>>>()?;

    Ok(VerifiedTree {
        entries: verified_entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn make_tree_with_files(root: &Path, files: &[(&str, &[u8])]) -> Manifest {
        let mut entries = Vec::new();
        for &(rel, data) in files {
            let path = root.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&path, data).unwrap();
            entries.push(Entry {
                path: rel.into(),
                bytes: data.len() as u64,
                sha256: super::super::digest(data),
            });
        }
        Manifest { entries }
    }

    #[test]
    fn verify_with_receipt_fast_path_passes_after_rename_and_rejects_tamper_swap_and_unlisted() {
        let tmp = tempfile::tempdir().unwrap();
        let base = crate::file_paths::absolute(&std::fs::canonicalize(tmp.path()).unwrap())
            .unwrap();
        let stage = base.join("stage");
        let dest = base.join("dest");
        std::fs::create_dir_all(&stage).unwrap();

        let manifest = make_tree_with_files(
            &stage,
            &[
                ("assets/a.txt", b"alpha-content-001"),
                ("assets/sub/b.txt", b"bravo-content-002"),
            ],
        );
        let cancel = CancellationToken::new();

        // Initial full verification produces a VerifiedTree receipt.
        let receipt = verify_with_receipt(&stage, &manifest, &[], None, &cancel).unwrap();
        assert_eq!(receipt.entries.len(), 2);

        // Rename directory (tree -> versions/<id> pattern) and verify with receipt.
        std::fs::rename(&stage, &dest).unwrap();
        let after_rename =
            verify_with_receipt(&dest, &manifest, &[], Some(&receipt), &cancel).unwrap();
        for (path, before) in &receipt.entries {
            let after = &after_rename.entries[path];
            assert!(
                before.same_after_rename(after),
                "receipt fast-path must match after directory rename for {path}"
            );
            assert!(after.same_exact(after));
        }

        // Case 1: Unlisted file must fail with UNLISTED_FILE even when valid receipt is supplied.
        let extra = dest.join("assets/rogue.txt");
        std::fs::write(&extra, b"sneaky").unwrap();
        let err = verify_with_receipt(&dest, &manifest, &[], Some(&after_rename), &cancel)
            .err()
            .expect("unlisted file must fail");
        assert_eq!(err.code, "UNLISTED_FILE");
        std::fs::remove_file(&extra).unwrap();

        // Case 2: Swapping a file with a new inode of identical size & mtime invalidates receipt -> CONTENT_INVALID.
        let target_a = dest.join("assets/a.txt");
        let orig_mtime = std::fs::metadata(&target_a).unwrap().modified().unwrap();
        let replacement = base.join("swap.tmp");
        let mut tampered = b"alpha-content-001".to_vec();
        tampered[0] ^= 0x01; // 1-byte tamper, identical length
        std::fs::write(&replacement, &tampered).unwrap();
        File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(orig_mtime)
            .unwrap();
        std::fs::rename(&replacement, &target_a).unwrap();
        let err = verify_with_receipt(&dest, &manifest, &[], Some(&after_rename), &cancel)
            .err()
            .expect("swapped 1-byte tampered file must fail");
        assert_eq!(err.code, "CONTENT_INVALID");

        // Restore valid file and capture fresh receipt.
        std::fs::write(&target_a, b"alpha-content-001").unwrap();
        let fresh_receipt = verify_with_receipt(&dest, &manifest, &[], None, &cancel).unwrap();

        // Case 3: In-place 1-byte tamper with mtime advance invalidates receipt -> CONTENT_INVALID.
        let mut file = File::options().write(true).open(&target_a).unwrap();
        file.write_all(&tampered).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(5))
            .unwrap();
        drop(file);
        let err = verify_with_receipt(&dest, &manifest, &[], Some(&fresh_receipt), &cancel)
            .err()
            .expect("in-place 1-byte tamper must fail");
        assert_eq!(err.code, "CONTENT_INVALID");
    }
}
