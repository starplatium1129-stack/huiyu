use super::*;
use axum::body::Bytes;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Write,
    sync::{Arc, Mutex, OnceLock},
};

const MAX_BYTES: usize = 16 * 1024 * 1024;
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
    bytes: usize,
}
impl Default for Encoded {
    fn default() -> Self {
        Self {
            identities: HashMap::new(),
            observations: HashMap::new(),
            // File names are allowlisted. The byte budget below bounds the bodies.
            entries: lru::LruCache::unbounded(),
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
            self.identities.insert(name.into(), identity.clone());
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
            let (identity, bytes, persist) = match read {
                Read::Hit(projection) => return Ok(Some(projection)),
                Read::Unprojected => return Ok(None),
                Read::Wait => {
                    guard = Some(flight.lock().unwrap());
                    continue;
                }
                Read::Encode(identity, bytes, persist) => (identity, bytes, persist),
            };
            // Compress after returning the connection to readers.
            if persist {
                let stamp = projection_snapshot::identity(&identity.0, &identity.1);
                let _ = projection_snapshot::write(&options.database, name, &stamp, &bytes);
            }
            let vary = bytes.len() >= 32 * 1024;
            let packed = if accepts_gzip && vary {
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                encoder.write_all(&bytes)?;
                let packed = encoder.finish()?;
                (packed.len() < bytes.len()).then(|| Bytes::from(packed))
            } else {
                None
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
                gzip: packed.is_some(),
                bytes: packed.unwrap_or(bytes),
                vary,
            };
            self.encoded
                .lock()
                .unwrap()
                .publish(&identity, key, &projection);
            return Ok(Some(projection));
        }
    }
}
