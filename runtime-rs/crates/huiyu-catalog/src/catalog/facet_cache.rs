use super::*;
use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{Arc, Mutex},
};

const MAX_BYTES: usize = 1024 * 1024;

struct EncodedSize(usize);

/// Sparse posting lists over the grouped SQL rows. A posting id represents
/// all records with one exact tuple, so counting does not scan record JSON.
#[derive(Default)]
pub(super) struct Filters {
    weights: Vec<i64>,
    postings: [HashMap<String, Vec<usize>>; 3],
    bytes: usize,
    overflowed: bool,
}
impl Filters {
    pub(super) fn add(&mut self, values: [&str; 3], count: i64) {
        if self.overflowed { return; }
        let id = self.weights.len();
        self.weights.push(count);
        self.bytes += std::mem::size_of::<i64>();
        for (value, posting) in values.into_iter().zip(self.postings.iter_mut()) {
            if !posting.contains_key(value) {
                self.bytes += value.len() + 96;
                posting.insert(value.to_owned(), Vec::new());
            }
            posting.get_mut(value).unwrap().push(id);
            self.bytes += std::mem::size_of::<usize>() * 2;
        }
        if self.bytes > MAX_BYTES / 2 {
            *self = Self { overflowed:true, ..Self::default() };
        }
    }
    pub(super) fn count(&self, values: [&str; 3]) -> Option<i64> {
        if self.overflowed { return None; }
        let mut lists: [&[usize]; 3] = [&[];3];
        let mut used = 0;
        for (value, posting) in values.into_iter().zip(&self.postings) {
            if value.is_empty() { continue; }
            let Some(ids) = posting.get(value) else { return Some(0); };
            lists[used] = ids;
            used += 1;
        }
        let selected = &mut lists[..used];
        if selected.is_empty() { return None; }
        selected.sort_unstable_by_key(|ids|ids.len());
        Some(selected[0].iter().copied().filter(|id| selected[1..].iter().all(|list|list.binary_search(id).is_ok()))
            .map(|id| self.weights[id]).sum())
    }
}
pub(super) type Facets = (Arc<Value>, i64, Arc<Filters>);

impl Write for EncodedSize {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Generation {
    database: PathBuf,
    file: crate::file_identity::Identity,
    stamps: Vec<i64>,
}

#[derive(Default)]
struct Entries {
    generations: HashMap<String, Generation>,
    kinds: HashMap<String, (Facets, usize)>,
    bytes: usize,
}

/// Owned by AppState, not the per-request connection. Six independently versioned
/// query kinds share a 1 MiB encoded budget.
#[derive(Default)]
pub struct FacetCache(Mutex<Entries>);

impl FacetCache {
    pub(super) fn select(
        &self,
        catalog: &Catalog,
        kind: &str,
    ) -> Result<(Generation, Option<Facets>, i64)> {
        let mut entries = self.0.lock().unwrap();
        // The first SELECT of the deferred transaction pins the same revision
        // used by count, page and facets. Serialize generation selection so a
        // late reader cannot select an older snapshot after a newer one.
        let version = catalog.version()?;
        let kinds = if kind == "media" {
            vec!["scene", "blueprint"]
        } else {
            vec![kind]
        };
        let generation = Generation {
            database: catalog.options.database.canonicalize()?,
            file: crate::file_identity::path(&catalog.options.database, false)?,
            stamps: kinds
                .into_iter()
                .map(|kind| catalog.kind_stamp(kind))
                .collect::<Result<_>>()?,
        };
        if entries.generations.get(kind) != Some(&generation) {
            if let Some((_, bytes)) = entries.kinds.remove(kind) {
                entries.bytes -= bytes;
            }
            entries.generations.insert(kind.into(), generation.clone());
        }
        let value = entries
            .kinds
            .get(kind)
            .map(|(facets, _)| facets.clone());
        drop(entries);
        Ok((generation, value, version))
    }

    pub(super) fn publish(
        &self,
        generation: Generation,
        kind: &str,
        facets: Facets,
    ) -> Result<()> {
        let mut size = EncodedSize(0);
        serde_json::to_writer(&mut size, &(facets.0.as_ref(), facets.1))?;
        let bytes = size.0.saturating_add(facets.2.bytes);
        let mut entries = self.0.lock().unwrap();
        // Misses are computed outside the mutex. Never publish a late result
        // into another revision, or keep an unbounded facet set.
        if entries.generations.get(kind) != Some(&generation)
            || entries.kinds.contains_key(kind)
            || bytes > MAX_BYTES
        {
            return Ok(());
        }
        if entries.bytes + bytes > MAX_BYTES {
            entries.kinds.clear();
            entries.bytes = 0;
        }
        entries.bytes += bytes;
        entries.kinds.insert(kind.to_owned(), (facets, bytes));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grouped_postings_count_true_intersections_and_unknown_values() {
        let mut counts = Filters::default();
        counts.add(["nene","daily","all"],14);
        counts.add(["nene","daily","r15"],2);
        counts.add(["natsume","daily","all"],31);
        counts.add(["nene","fantasy","all"],7);
        assert_eq!(counts.count(["nene","daily",""]),Some(16));
        assert_eq!(counts.count(["nene","","all"]),Some(21));
        assert_eq!(counts.count(["","daily","all"]),Some(45));
        assert_eq!(counts.count(["","missing",""]),Some(0));
    }
}
