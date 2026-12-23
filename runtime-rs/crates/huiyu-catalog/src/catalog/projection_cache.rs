use super::*;
pub use huiyu_desktop_protocol::catalog::SnapshotSlice;
use axum::body::Bytes;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Write,
    sync::{Arc, Mutex, OnceLock},
};

const MAX_BYTES: usize = 48 * 1024 * 1024;
type Identity = (crate::file_identity::Identity, Vec<i64>);
type Observation = (uuid::Uuid, i64);

#[derive(Clone, Debug)]
pub struct Projection {
    pub bytes: Bytes,
    pub gzip: bool,
    pub vary: bool,
    pub tag: String,
}

struct Encoded {
    identities: HashMap<String, Identity>,
    observations: HashMap<String, Observation>,
    entries: lru::LruCache<(String, bool), Projection>,
    snapshots: HashMap<String, SnapshotSlice>,
    bytes: usize,
}
impl Default for Encoded {
    fn default() -> Self {
        Self {
            identities: HashMap::new(),
            observations: HashMap::new(),
            // File names are allowlisted. The byte budget below bounds the bodies.
            entries: lru::LruCache::unbounded(),
            snapshots: HashMap::new(),
            bytes: 0,
        }
    }
}
impl Encoded {
    fn select(&mut self, name: &str, identity: &Identity, observed: Observation) {
        self.observations.insert(name.into(), observed);
        if self.identities.get(name) != Some(identity) {
            for gzip in [false, true] {
                if let Some(previous) = self.entries.pop(&(name.to_owned(), gzip)) {
                    self.bytes -= previous.bytes.len();
                }
            }
            self.snapshots.remove(name);
            self.identities.insert(name.into(), identity.clone());
        }
    }
    fn publish_snapshot(&mut self, identity: &Identity, name: &str, slice: &SnapshotSlice) {
        if self.identities.get(name) == Some(identity) {
            self.snapshots.insert(name.into(), slice.clone());
        }
    }
    fn publish(&mut self, identity: &Identity, key: (String, bool), projection: &Projection) {
        // An older request can finish encoding after a newer commit has already
        // populated the cache. It may answer its own reader, never rewind the cache.
        let size = projection.bytes.len();
        if self.identities.get(&key.0) != Some(identity) || size > MAX_BYTES {
            return;
        }
        if let Some(previous) = self.entries.pop(&key) {
            self.bytes -= previous.bytes.len();
        }
        while self.bytes + size > MAX_BYTES {
            let Some((_, oldest)) = self.entries.pop_lru() else {
                break;
            };
            self.bytes -= oldest.bytes.len();
        }
        self.bytes += size;
        self.entries.put(key, projection.clone());
    }
}

/// Local read projections only. Remote review/revocation always uses its own path.
#[derive(Default)]
pub struct ProjectionCache {
    reader: Reader,
    encoded: Mutex<Encoded>,
    encoder: OnceLock<uuid::Uuid>,
    // Keys are restricted to the finite projected-file allowlist.
    flights: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

enum Read {
    Hit(Projection),
    Wait,
    Unprojected,
    ReadyGzip(Identity, Bytes),
    Encode(Identity, Bytes, bool),
}

impl ProjectionCache {
    pub fn read(
        &self,
        options: Options,
        name: &str,
        accepts_gzip: bool,
    ) -> Result<Option<Projection>> {
        if !views::projected_file(name) {
            return Ok(None);
        }
        let key = (name.to_owned(), accepts_gzip);
        let flight = self
            .flights
            .lock()
            .unwrap()
            .entry(name.into())
            .or_default()
            .clone();
        // A leader can encode from its first read snapshot. Warm followers
        // reuse the reader and only cold followers wait on the encoder.
        let mut guard = flight.try_lock().ok();
        let cold_follower =
            guard.is_none() && !self.encoded.lock().unwrap().entries.contains(&key);
        if cold_follower {
            // Release the cache lock before waiting. Recheck authority afterward.
            guard = Some(flight.lock().unwrap());
        }
        loop {
            let read = self.reader.with(options.clone(), |catalog, file, observed| {
                {
                    let mut cache = self.encoded.lock().unwrap();
                    if cache.observations.get(name) == Some(&observed)
                        && let Some(projection) = cache.entries.get(&key)
                    {
                        return Ok(Read::Hit(projection.clone()));
                    }
                }
                let transaction = catalog.connection.unchecked_transaction()?;
                let identity = (file.clone(), catalog.projection_stamp(name)?);
                {
                    let mut cache = self.encoded.lock().unwrap();
                    cache.select(name, &identity, observed);
                    if let Some(projection) = cache.entries.get(&key) {
                        return Ok(Read::Hit(projection.clone()));
                    }
                }
                if guard.is_none() {
                    // Don't pin a database snapshot while waiting for a flight.
                    return Ok(Read::Wait);
                }
                let stamp = projection_snapshot::identity(&identity.0, &identity.1);
                if accepts_gzip
                    && let Some(gz_bytes) =
                        projection_snapshot::read(&options.database, &format!("{name}.gz"), &stamp)
                {
                    transaction.commit()?;
                    return Ok(Read::ReadyGzip(identity, gz_bytes));
                }
                if let Some(bytes) = projection_snapshot::read(&options.database, name, &stamp) {
                    transaction.commit()?;
                    return Ok(Read::Encode(identity, bytes, false));
                }
                let Some(raw) = catalog.projection_bytes(name)? else {
                    return Ok(Read::Unprojected);
                };
                transaction.commit()?;
                Ok(Read::Encode(identity, Bytes::from(raw), true))
            })?;
            let (identity, body, gzip, vary) = match read {
                Read::Hit(projection) => return Ok(Some(projection)),
                Read::Unprojected => return Ok(None),
                Read::Wait => {
                    guard = Some(flight.lock().unwrap());
                    continue;
                }
                Read::ReadyGzip(identity, gz_bytes) => (identity, gz_bytes, true, true),
                Read::Encode(identity, bytes, persist) => {
                    // Compress after returning the connection to readers.
                    let stamp = projection_snapshot::identity(&identity.0, &identity.1);
                    if persist {
                        let _ = projection_snapshot::write(&options.database, name, &stamp, &bytes);
                    }
                    let vary = bytes.len() >= 32 * 1024;
                    let packed = if accepts_gzip && vary {
                        let mut encoder =
                            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                        encoder.write_all(&bytes)?;
                        let packed = encoder.finish()?;
                        if packed.len() < bytes.len() {
                            let gz_bytes = Bytes::from(packed);
                            let _ = projection_snapshot::write(
                                &options.database,
                                &format!("{name}.gz"),
                                &stamp,
                                &gz_bytes,
                            );
                            Some(gz_bytes)
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    let gzip = packed.is_some();
                    (identity, packed.unwrap_or(bytes), gzip, vary)
                }
            };
            // The same authority key already governs byte-cache validity. Bind
            // validators to this encoder lifetime as well, so a changed binary
            // cannot validate a previous process's differently encoded response.
            let stamp = format!(
                "{:?}/{}/{}",
                identity,
                self.encoder.get_or_init(uuid::Uuid::new_v4),
                name
            );
            let projection = Projection {
                tag: hex::encode(Sha256::digest(stamp.as_bytes())),
                gzip,
                bytes: body,
                vary,
            };
            self.encoded
                .lock()
                .unwrap()
                .publish(&identity, key, &projection);
            return Ok(Some(projection));
        }
    }

    pub fn snapshot_slice(&self, options: Options, name: &str) -> Result<Option<SnapshotSlice>> {
        if !views::projected_file(name) {
            return Ok(None);
        }
        let flight = self
            .flights
            .lock()
            .unwrap()
            .entry(name.into())
            .or_default()
            .clone();
        let mut guard = flight.try_lock().ok();
        let cold_follower =
            guard.is_none() && !self.encoded.lock().unwrap().snapshots.contains_key(name);
        if cold_follower {
            guard = Some(flight.lock().unwrap());
        }
        enum SliceRead {
            Hit(SnapshotSlice),
            Wait,
            Unavailable,
            Persist(Identity, Vec<u8>),
            Ready(Identity, projection_snapshot::SnapshotDescriptor),
        }
        loop {
            let read = self.reader.with(options.clone(), |catalog, file, observed| {
                {
                    let cache = self.encoded.lock().unwrap();
                    if cache.observations.get(name) == Some(&observed)
                        && let Some(slice) = cache.snapshots.get(name)
                    {
                        return Ok(SliceRead::Hit(slice.clone()));
                    }
                }
                let transaction = catalog.connection.unchecked_transaction()?;
                let identity = (file.clone(), catalog.projection_stamp(name)?);
                {
                    let mut cache = self.encoded.lock().unwrap();
                    cache.select(name, &identity, observed);
                    if let Some(slice) = cache.snapshots.get(name) {
                        return Ok(SliceRead::Hit(slice.clone()));
                    }
                }
                if guard.is_none() {
                    return Ok(SliceRead::Wait);
                }
                let stamp = projection_snapshot::identity(&identity.0, &identity.1);
                if let Some(desc) = projection_snapshot::inspect(&options.database, name, &stamp) {
                    transaction.commit()?;
                    return Ok(SliceRead::Ready(identity, desc));
                }
                let Some(raw) = catalog.projection_bytes(name)? else {
                    return Ok(SliceRead::Unavailable);
                };
                transaction.commit()?;
                Ok(SliceRead::Persist(identity, raw))
            })?;
            let (identity, desc) = match read {
                SliceRead::Hit(slice) => return Ok(Some(slice)),
                SliceRead::Unavailable => return Ok(None),
                SliceRead::Wait => {
                    guard = Some(flight.lock().unwrap());
                    continue;
                }
                SliceRead::Ready(identity, desc) => (identity, desc),
                SliceRead::Persist(identity, raw) => {
                    let stamp = projection_snapshot::identity(&identity.0, &identity.1);
                    let Some(desc) =
                        projection_snapshot::write_described(&options.database, name, &stamp, &raw)
                    else {
                        return Ok(None);
                    };
                    (identity, desc)
                }
            };
            let etag_seed = format!(
                "{:?}/{}/{}",
                identity,
                self.encoder.get_or_init(uuid::Uuid::new_v4),
                name
            );
            let slice = SnapshotSlice {
                file_name: format!("{name}.rkyv"),
                stamp_hex: hex::encode(desc.stamp),
                etag: hex::encode(Sha256::digest(etag_seed.as_bytes())),
                archive_len: desc.archive_len,
                payload_offset: desc.payload_offset,
                payload_len: desc.payload_len,
            };
            self.encoded
                .lock()
                .unwrap()
                .publish_snapshot(&identity, name, &slice);
            return Ok(Some(slice));
        }
    }
}
