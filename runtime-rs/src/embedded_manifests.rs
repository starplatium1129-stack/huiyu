use rkyv::{Archive, rancor::Error as RkyvError};
use std::sync::LazyLock;

// Must stay field-for-field identical to `src/build.rs::EmbeddedManifests`.
#[allow(dead_code)]
#[derive(Archive)]
struct EmbeddedManifests {
    voice_packs_json: String,
    presets_json: Vec<u8>,
    presets_etag: String,
    docs_redirects: Vec<(String, String)>,
}

const RAW_BYTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/embedded_manifests.rkyv"));

static ARCHIVE: LazyLock<&'static ArchivedEmbeddedManifests> = LazyLock::new(|| {
    // Copy into an aligned leaked buffer if include_bytes! alignment < 16.
    // On typical targets we align once at startup (~30 KB total).
    let mut aligned = rkyv::util::AlignedVec::<16>::with_capacity(RAW_BYTES.len());
    aligned.extend_from_slice(RAW_BYTES);
    let leaked: &'static [u8] = Box::leak(aligned.into_boxed_slice());
    rkyv::access::<ArchivedEmbeddedManifests, RkyvError>(leaked)
        .expect("build.rs generated valid embedded_manifests.rkyv")
});

pub(crate) fn voice_packs_json() -> &'static str {
    ARCHIVE.voice_packs_json.as_str()
}

pub(crate) fn presets_json() -> (&'static [u8], &'static str) {
    (ARCHIVE.presets_json.as_slice(), ARCHIVE.presets_etag.as_str())
}

pub(crate) fn docs_redirect(path: &str) -> Option<&'static str> {
    let slice = ARCHIVE.docs_redirects.as_slice();
    slice
        .binary_search_by(|entry| entry.0.as_str().cmp(path))
        .ok()
        .map(|idx| slice[idx].1.as_str())
}
