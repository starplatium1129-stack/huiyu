use super::*;
use rayon::prelude::*;
use std::{
    borrow::Cow,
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

#[derive(Deserialize)]
#[serde(untagged)]
enum AliasMaybeStr<'a> {
    Str(#[serde(borrow)] Cow<'a, str>),
    Other(serde::de::IgnoredAny),
}

impl<'a> AliasMaybeStr<'a> {
    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_ref()),
            Self::Other(_) => None,
        }
    }
}

#[derive(Deserialize)]
struct AliasPopular<'a> {
    #[serde(rename = "originalName", borrow)]
    original_name: Option<AliasMaybeStr<'a>>,
    #[serde(rename = "displayName", borrow)]
    display_name: Option<AliasMaybeStr<'a>>,
    #[serde(borrow)]
    aliases: Option<Vec<AliasMaybeStr<'a>>>,
    #[serde(rename = "characterTokens", borrow)]
    character_tokens: Option<Vec<AliasMaybeStr<'a>>>,
}

#[derive(Deserialize)]
struct AliasRecordPayload<'a> {
    #[serde(borrow)]
    popular: Option<AliasPopular<'a>>,
}

struct ParsedAliases {
    id: String,
    exact: Vec<String>,
    folded: Vec<String>,
}

impl AliasIndex {
    fn build(catalog: &Catalog) -> Result<Self> {
        let mut statement = catalog.connection.prepare_cached(
            "SELECT id,payload FROM content_records
             WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object'
             ORDER BY id",
        )?;
        let raw_rows: Vec<(String, String)> = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let per_row: Vec<ParsedAliases> = raw_rows
            .par_iter()
            .map(|(id, raw)| -> Result<Option<ParsedAliases>> {
                let parsed: AliasRecordPayload<'_> = serde_json::from_str(raw)?;
                let Some(popular) = parsed.popular else {
                    return Ok(None);
                };
                let mut exact = HashSet::new();
                for field in [popular.original_name.as_ref(), popular.display_name.as_ref()]
                    .into_iter()
                    .flatten()
                    .filter_map(AliasMaybeStr::as_str)
                {
                    exact.insert(field.trim());
                }
                for list in [popular.aliases.as_ref(), popular.character_tokens.as_ref()]
                    .into_iter()
                    .flatten()
                {
                    for field in list.iter().filter_map(AliasMaybeStr::as_str) {
                        exact.insert(field.trim());
                    }
                }
                let folded: HashSet<String> = exact.iter().map(|name| name.to_lowercase()).collect();
                Ok(Some(ParsedAliases {
                    id: id.clone(),
                    exact: exact.into_iter().map(str::to_owned).collect(),
                    folded: folded.into_iter().collect(),
                }))
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect();
        let mut index = Self::default();
        for row in per_row {
            for name in row.exact {
                index.exact.entry(name).or_default().push(row.id.clone());
            }
            for name in row.folded {
                index.folded.entry(name).or_default().push(row.id.clone());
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
