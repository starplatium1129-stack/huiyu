use super::*;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, LazyLock, Mutex, OnceLock, PoisonError},
};

const MAX_DATABASES: usize = 4;

#[derive(PartialEq, Eq)]
struct Generation {
    database: PathBuf,
    file: crate::file_identity::Identity,
    character_stamp: i64,
}

struct Entry {
    generation: Generation,
    index: OnceLock<Arc<AliasIndex>>,
}

type AliasCacheEntries = VecDeque<Arc<Entry>>;
static ALIAS_CACHE: LazyLock<Mutex<AliasCacheEntries>> = LazyLock::new(Mutex::default);

impl Entry {
    fn select(catalog: &Catalog) -> Result<Arc<Self>> {
        let mut entries = ALIAS_CACHE.lock().unwrap_or_else(PoisonError::into_inner);
        // The stamp pins the read snapshot. Select generations in that same order.
        let generation = Generation {
            database: catalog.options.database.canonicalize()?,
            file: crate::file_identity::path(&catalog.options.database, false)?,
            character_stamp: catalog.kind_stamp("character")?,
        };
        if let Some(entry) = entries.iter().find(|entry| entry.generation == generation) {
            return Ok(entry.clone());
        }
        entries.retain(|entry| entry.generation.database != generation.database);
        if entries.len() == MAX_DATABASES {
            entries.pop_front();
        }
        let entry = Arc::new(Self {
            generation,
            index: OnceLock::new(),
        });
        entries.push_back(entry.clone());
        Ok(entry)
    }
}

pub(super) fn index(catalog: &Catalog) -> Result<Arc<AliasIndex>> {
    // A caller-owned transaction can see changes that may still roll back.
    if !catalog.connection.is_autocommit() {
        return AliasIndex::build(catalog).map(Arc::new);
    }
    let transaction = catalog.connection.unchecked_transaction()?;
    let entry = Entry::select(catalog)?;
    if let Some(index) = entry.index.get() {
        transaction.commit()?;
        return Ok(index.clone());
    }
    let index = Arc::new(AliasIndex::build(catalog)?);
    transaction.commit()?;
    // A late builder holds only its own generation's slot, even after eviction.
    Ok(entry.index.get_or_init(|| index).clone())
}

#[derive(Default)]
pub(super) struct AliasIndex {
    exact: HashMap<String, Vec<String>>,
    folded: HashMap<String, Vec<String>>,
}

impl AliasIndex {
    fn build(catalog: &Catalog) -> Result<Self> {
        let mut statement = catalog.connection.prepare(
            "SELECT id,json_extract(payload,'$.popular') FROM content_records
             WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object'
             ORDER BY id",
        )?;
        let mut rows = statement.query([])?;
        let mut index = Self::default();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let raw: String = row.get(1)?;
            let popular: Value = serde_json::from_str(&raw)?;
            let exact: HashSet<_> = ["originalName", "displayName"]
                .into_iter()
                .filter_map(|field| popular[field].as_str())
                .chain(
                    ["aliases", "characterTokens"]
                        .into_iter()
                        .filter_map(|field| popular[field].as_array())
                        .flatten()
                        .filter_map(Value::as_str),
                )
                .map(str::trim)
                .collect();
            let folded: HashSet<_> = exact.iter().map(|name| name.to_lowercase()).collect();
            for name in exact {
                index
                    .exact
                    .entry(name.to_owned())
                    .or_default()
                    .push(id.clone());
            }
            for name in folded {
                index.folded.entry(name).or_default().push(id.clone());
            }
        }
        Ok(index)
    }

    pub(super) fn ids(&self, character: &str) -> &[String] {
        self.exact
            .get(character)
            .filter(|ids| !ids.is_empty())
            .or_else(|| self.folded.get(&character.to_lowercase()))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}
