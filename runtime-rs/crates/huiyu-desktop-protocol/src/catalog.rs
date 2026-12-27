//! Authenticated catalog slice metadata, shared by the runtime producer and desktop reader.
//! The 80-byte disk header below is NOT the WebView's 64-byte seqlock header.
use serde::{Deserialize, Serialize};

pub const SLICE_ACTION: &str = "catalog-projection-slice";
pub const SLICE_BATCH_ACTION: &str = "catalog-projection-slices";
pub const MAX_BATCH_SLICES: usize = 24;
pub const CACHE_DIRECTORY: &str = "catalog-derived-v1";
pub const SNAPSHOT_MAGIC: &[u8; 8] = b"HYPJ0001";
pub const HEADER_BYTES: usize = 80;
pub const MAX_ARCHIVE_BYTES: usize = 16 * 1024 * 1024;

const PROJECTED_CATALOG_FILES: &[&str] = &[
    "popular-directory.json",
    "character-archive.json",
    "character-chat.json",
    "character-chat-directory.json",
    "character-drawing.json",
    "scene-titles.json",
    "characters.json",
    "popular-characters.json",
    "scene-blueprints.json",
    "curation.json",
    "tags.json",
    "tags-dictionary.json",
    "loras.json",
    "scenes.json",
    "scenes-nene.json",
    "scenes-natsume.json",
    "scenes-shared.json",
    "scenes-core.json",
    "scenes-index.json",
];

pub fn projected_file(name: &str) -> bool {
    PROJECTED_CATALOG_FILES.contains(&name)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSlice<Etag = String> {
    pub file_name: String,
    pub stamp_hex: String,
    // The runtime always sends a String. Older producers may omit the optional
    // HTTP cache tag; a reader can choose a lenient Etag without relaxing bounds.
    #[serde(default)]
    pub etag: Etag,
    pub archive_len: u64,
    pub payload_offset: u64,
    pub payload_len: u64,
}

impl<Etag> SnapshotSlice<Etag> {
    pub fn stamp(&self) -> Option<[u8; 32]> {
        let mut stamp = [0; 32];
        hex::decode_to_slice(&self.stamp_hex, &mut stamp).ok()?;
        Some(stamp)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(bound(deserialize = "Etag: Deserialize<'de> + Default"))]
pub struct SliceReply<Etag = String> {
    eligible: bool,
    #[serde(flatten)]
    slice: Option<SnapshotSlice<Etag>>,
}

impl<Etag> SliceReply<Etag> {
    pub fn new(slice: Option<SnapshotSlice<Etag>>) -> Self {
        Self {
            eligible: slice.is_some(),
            slice,
        }
    }

    pub fn into_slice(self) -> Option<SnapshotSlice<Etag>> {
        self.slice.filter(|_| self.eligible)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    bound(deserialize = "Etag: Deserialize<'de> + Default")
)]
pub struct NamedSliceReply<Etag = String> {
    pub name: String,
    pub eligible: bool,
    #[serde(flatten)]
    pub slice: Option<SnapshotSlice<Etag>>,
}

impl<Etag> NamedSliceReply<Etag> {
    pub fn new(name: String, slice: Option<SnapshotSlice<Etag>>) -> Self {
        Self {
            name,
            eligible: slice.is_some(),
            slice,
        }
    }

    pub fn into_slice(self) -> Option<SnapshotSlice<Etag>> {
        self.slice.filter(|_| self.eligible)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    bound(deserialize = "Etag: Deserialize<'de> + Default")
)]
pub struct BatchSliceReply<Etag = String> {
    pub slices: Vec<NamedSliceReply<Etag>>,
}

pub fn validate_batch_names(names: &[String]) -> bool {
    !names.is_empty()
        && names.len() <= MAX_BATCH_SLICES
        && names.iter().all(|name| projected_file(name))
}

pub fn encode_header(len: u64, stamp: &[u8; 32], digest: &[u8; 32]) -> [u8; HEADER_BYTES] {
    let mut head = [0; HEADER_BYTES];
    head[..8].copy_from_slice(SNAPSHOT_MAGIC);
    head[8..16].copy_from_slice(&len.to_le_bytes());
    head[16..48].copy_from_slice(stamp);
    head[48..].copy_from_slice(digest);
    head
}

pub struct SnapshotHeader<'a> {
    pub archive_len: u64,
    pub digest: &'a [u8; 32],
}

impl<'a> SnapshotHeader<'a> {
    /// Checks layout version and expected generation only. Length bounds and archive
    /// digest verification remain the caller's responsibility.
    pub fn for_stamp(head: &'a [u8; HEADER_BYTES], stamp: &[u8; 32]) -> Option<Self> {
        if &head[..8] != SNAPSHOT_MAGIC || &head[16..48] != stamp {
            return None;
        }
        Some(Self {
            archive_len: u64::from_le_bytes(head[8..16].try_into().ok()?),
            digest: head[48..].try_into().ok()?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_names_and_named_slice_reply_enforce_bounds() {
        let valid = vec!["characters.json".to_string(), "scenes.json".to_string()];
        assert!(validate_batch_names(&valid));
        assert!(!validate_batch_names(&[]));
        assert!(!validate_batch_names(&["../secrets.json".to_string()]));
        let too_many: Vec<String> = (0..=MAX_BATCH_SLICES)
            .map(|_| "characters.json".to_string())
            .collect();
        assert!(!validate_batch_names(&too_many));

        let empty = NamedSliceReply::<String>::new("characters.json".into(), None);
        assert!(!empty.eligible);
        assert!(empty.into_slice().is_none());

        let slice: SnapshotSlice<String> = SnapshotSlice {
            file_name: "characters.json.rkyv".into(),
            stamp_hex: "00".repeat(32),
            etag: "\"v1\"".into(),
            archive_len: 128,
            payload_offset: 16,
            payload_len: 64,
        };
        let present = NamedSliceReply::new("characters.json".into(), Some(slice));
        assert!(present.eligible);
        assert_eq!(present.into_slice().unwrap().payload_len, 64);
    }
}
