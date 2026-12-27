use super::*;
use rayon::prelude::*;

fn parse_json_rows_parallel(raw: Vec<String>) -> Result<Vec<Value>> {
    raw.into_par_iter()
        .map(|s| serde_json::from_str::<Value>(&s).map_err(ApiError::from))
        .collect()
}

#[derive(Deserialize)]
struct DirectoryRecordPayload<'a> {
    #[serde(borrow)]
    popular: Option<DirectoryPopular<'a>>,
    #[serde(borrow)]
    profile: Option<DirectoryProfile<'a>>,
}

#[derive(Deserialize)]
struct DirectoryPopular<'a> {
    #[serde(borrow)]
    id: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "displayName", borrow)]
    display_name: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "originalName", borrow)]
    original_name: Option<&'a serde_json::value::RawValue>,
    #[serde(borrow)]
    franchise: Option<&'a serde_json::value::RawValue>,
    #[serde(borrow)]
    aliases: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "characterTokens", borrow)]
    character_tokens: Option<&'a serde_json::value::RawValue>,
}

#[derive(Deserialize)]
struct DirectoryProfile<'a> {
    #[serde(borrow)]
    portrait: Option<DirectoryPortrait<'a>>,
}

#[derive(Deserialize)]
struct DirectoryPortrait<'a> {
    #[serde(borrow)]
    image: Option<std::borrow::Cow<'a, str>>,
}

#[derive(Deserialize)]
struct ArchiveRecordPayload<'a> {
    #[serde(borrow)]
    profile: Option<&'a serde_json::value::RawValue>,
}

struct ArchiveProfileVisitor;
impl<'de> serde::de::Visitor<'de> for ArchiveProfileVisitor {
    type Value = Vec<u8>;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut out = Vec::with_capacity(2048);
        out.push(b'{');
        let mut first = true;
        while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
            let raw: &'de serde_json::value::RawValue = map.next_value()?;
            if key == "relationshipGraph" {
                continue;
            }
            if !first {
                out.push(b',');
            }
            first = false;
            serde_json::to_writer(&mut out, &key).map_err(serde::de::Error::custom)?;
            out.push(b':');
            out.extend_from_slice(raw.get().as_bytes());
        }
        out.push(b'}');
        Ok(out)
    }
}

fn strip_relationship_graph_bytes(raw_profile: &str) -> Result<Option<Vec<u8>>> {
    let trimmed = raw_profile.trim();
    if !trimmed.starts_with('{') {
        return Ok(None);
    }
    if trimmed.ends_with('}')
        && !trimmed.contains("relationshipGraph")
        && !trimmed.contains("\\u")
    {
        return Ok(Some(trimmed.as_bytes().to_vec()));
    }
    let mut de = serde_json::Deserializer::from_str(trimmed);
    serde::Deserializer::deserialize_map(&mut de, ArchiveProfileVisitor)
        .map(Some)
        .map_err(ApiError::from)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum MaybeStr<'a> {
    Str(#[serde(borrow)] std::borrow::Cow<'a, str>),
    Other(serde::de::IgnoredAny),
}

impl<'a> MaybeStr<'a> {
    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_ref()),
            Self::Other(_) => None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawRelations {
    pub ok: bool,
    pub version: i64,
    pub character_id: String,
    pub owner_id: Option<String>,
    pub has_graph: bool,
    pub graph: Option<Box<serde_json::value::RawValue>>,
}

#[derive(Serialize)]
pub struct RawBlueprints {
    pub ok: bool,
    pub version: i64,
    pub blueprints: Vec<Box<serde_json::value::RawValue>>,
}

#[derive(Serialize)]
pub struct RawCharacterBundle {
    pub ok: bool,
    pub version: i64,
    pub profile: Box<serde_json::value::RawValue>,
    pub character: Box<serde_json::value::RawValue>,
    pub blueprints: Vec<Box<serde_json::value::RawValue>>,
}

#[derive(Deserialize)]
struct BundleCharacterPayload<'a> {
    #[serde(borrow)]
    profile: Option<&'a serde_json::value::RawValue>,
    #[serde(borrow)]
    popular: Option<&'a serde_json::value::RawValue>,
}

#[derive(Deserialize)]
struct BundleOutfitPayload<'a> {
    #[serde(rename = "characterId", borrow)]
    character_id: Option<MaybeStr<'a>>,
    #[serde(borrow)]
    outfit: Option<&'a serde_json::value::RawValue>,
}

fn raw_null() -> Box<serde_json::value::RawValue> {
    serde_json::value::RawValue::from_string("null".to_owned()).expect("static JSON literal")
}

fn inject_outfits_into_popular_raw(
    popular_raw: &str,
    outfits: &[String],
) -> Result<Box<serde_json::value::RawValue>> {
    let trimmed = popular_raw.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return serde_json::value::RawValue::from_string(trimmed.to_owned()).map_err(ApiError::from);
    }
    if !trimmed.contains("outfits") && !trimmed.contains("\\u") {
        let extra: usize = 16 + outfits.iter().map(|s| s.len() + 1).sum::<usize>();
        let mut out = String::with_capacity(trimmed.len() + extra);
        let inner = trimmed[..trimmed.len() - 1].trim_end();
        out.push_str(inner);
        if inner.len() > 1 {
            out.push(',');
        }
        out.push_str("\"outfits\":[");
        for (idx, outfit) in outfits.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str(outfit);
        }
        out.push_str("]}");
        return serde_json::value::RawValue::from_string(out).map_err(ApiError::from);
    }
    let mut value: Value = serde_json::from_str(trimmed)?;
    if value.is_object() {
        let parsed = outfits
            .iter()
            .map(|raw| serde_json::from_str::<Value>(raw))
            .collect::<serde_json::Result<Vec<_>>>()?;
        value["outfits"] = Value::Array(parsed);
    }
    serde_json::value::RawValue::from_string(serde_json::to_string(&value)?).map_err(ApiError::from)
}

fn append_json_string_array_lower(names: &mut Vec<String>, raw_json: &str) {
    if !raw_json.trim_start().starts_with('[') {
        return;
    }
    if let Ok(items) = serde_json::from_str::<Vec<MaybeStr<'_>>>(raw_json) {
        for item in items.iter().filter_map(MaybeStr::as_str) {
            let norm = item.trim().to_lowercase();
            if !norm.is_empty() && !names.contains(&norm) {
                names.push(norm);
            }
        }
    }
}

#[derive(Deserialize)]
struct LightRelationshipGraph<'a> {
    #[serde(borrow)]
    work: Option<MaybeStr<'a>>,
    #[serde(borrow)]
    people: Option<Vec<LightRelationshipPerson<'a>>>,
}

#[derive(Deserialize)]
struct LightRelationshipPerson<'a> {
    #[serde(borrow)]
    id: Option<MaybeStr<'a>>,
    #[serde(borrow)]
    name: Option<MaybeStr<'a>>,
    #[serde(borrow)]
    aliases: Option<Vec<MaybeStr<'a>>>,
}

#[derive(Serialize)]
struct DirectoryOutput<'a> {
    id: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "displayName")]
    display_name: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "originalName")]
    original_name: Option<&'a serde_json::value::RawValue>,
    franchise: Option<&'a serde_json::value::RawValue>,
    aliases: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "characterTokens")]
    character_tokens: Option<&'a serde_json::value::RawValue>,
    #[serde(rename = "portraitPending")]
    portrait_pending: bool,
}

fn join_json_array(
    statement: &mut rusqlite::CachedStatement<'_>,
    params: impl rusqlite::Params,
    prefix: &[u8],
    suffix: &[u8],
) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(prefix.len() + suffix.len() + 4096);
    out.extend_from_slice(prefix);
    let mut rows = statement.query(params)?;
    let mut first = true;
    while let Some(row) = rows.next()? {
        if !first {
            out.push(b',');
        }
        first = false;
        out.extend_from_slice(text_column(row, 0)?.as_bytes());
    }
    out.extend_from_slice(suffix);
    Ok(out)
}

fn scene_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut data = json_column(row, 0)?;
    data["sortOrder"] = row.get::<_, i64>(1)?.into();
    data["createdAt"] = row
        .get::<_, Option<String>>(2)?
        .map(Value::String)
        .unwrap_or_default();
    data["updatedAt"] = row
        .get::<_, Option<String>>(3)?
        .map(Value::String)
        .unwrap_or_default();
    Ok(data)
}
impl Catalog {
    pub fn chat_cards(&self, id: Option<&str>) -> Result<Vec<Value>> {
        let mut query = self.connection.prepare_cached(
            "SELECT json_object(
                 'id', card.value->>'$.id', 'catalogId', c.id,
                 'name', card.value->>'$.document.data.name',
                 'description', substr(card.value->>'$.document.data.description',1,160),
                 'greeting', card.value->>'$.document.data.first_mes',
                 'alternateGreetings', COALESCE(card.value->'$.document.data.alternate_greetings', json('[]')),
                 'avatarUrl', '')
             FROM content_records d CROSS JOIN json_each(d.payload) card
             CROSS JOIN content_records c
             WHERE d.kind='document' AND d.id='chat-cards' AND d.deleted=0
                 AND (?1 IS NULL OR card.value->>'$.id'=?1)
                 AND c.kind='character' AND c.id=card.key AND c.deleted=0
             ORDER BY c.sort_order,c.id",
        )?;
        Ok(query
            .query_map([id], |row| json_column(row, 0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn chat_card_document(&self, card_id: &str) -> Result<Option<String>> {
        // Expand the document once, then seek each character by its primary key.
        // An unconstrained join can instead rescan the JSON for every character.
        Ok(self
            .connection
            .prepare_cached(
                "SELECT card.value->'$.document' FROM content_records d
                 CROSS JOIN json_each(d.payload) card
                 CROSS JOIN content_records c ON c.kind='character' AND c.id=card.key AND c.deleted=0
                 WHERE d.kind='document' AND d.id='chat-cards' AND d.deleted=0 AND card.value->>'$.id'=?1",
            )?
            .query_row([card_id], |row| row.get(0))
            .optional()?)
    }

    fn blueprint_rows(&self, id: &str) -> Result<Vec<Value>> {
        let mut statement = self.connection.prepare_cached("SELECT payload FROM content_records WHERE kind='blueprint' AND character_id=?1 AND deleted=0 ORDER BY sort_order,id")?;
        Ok(statement
            .query_map([id], |row| json_column(row, 0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }
    pub fn character_blueprints(&self, id: &str) -> Result<Value> {
        validation::key("character", id)?;
        let transaction = self.connection.unchecked_transaction()?;
        let version = self.version()?;
        let blueprints = self.blueprint_rows(id)?;
        transaction.commit()?;
        let mut value = json!({"ok":true,"version":version,"blueprints":null});
        value["blueprints"] = Value::Array(blueprints);
        Ok(value)
    }

    /// Zero-DOM blueprints lookup for HTTP responses: streams validated SQLite
    /// `payload` strings directly via `RawValue`.
    pub fn character_blueprints_raw(&self, id: &str) -> Result<RawBlueprints> {
        validation::key("character", id)?;
        let transaction = self.connection.unchecked_transaction()?;
        let version = self.version()?;
        let mut statement = self.connection.prepare_cached(
            "SELECT payload FROM content_records WHERE kind='blueprint' AND character_id=?1 AND deleted=0 ORDER BY sort_order,id",
        )?;
        let blueprints = statement
            .query_map([id], |row| {
                let raw: String = row.get(0)?;
                serde_json::value::RawValue::from_string(raw).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        transaction.commit()?;
        Ok(RawBlueprints {
            ok: true,
            version,
            blueprints,
        })
    }
    pub fn character_profile_exists(&self, id: &str) -> Result<bool> {
        // Match the profile identity exposed by characters.json.
        Ok(self
            .connection
            .prepare_cached(
                "SELECT 1 FROM content_records WHERE kind='character' AND deleted=0
             AND json_type(payload,'$.profile.id')='text'
             AND json_extract(payload,'$.profile.id')=?1 LIMIT 1",
            )?
            .exists([id])?)
    }
    pub fn portrait_image(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .prepare_cached(
                "SELECT payload->>'$.profile.portrait.image' FROM content_records
                 WHERE kind='character' AND id=?1 AND deleted=0 AND json_type(payload,'$.profile.portrait.image')='text'",
            )?
            .query_row([id], |row| row.get(0))
            .optional()?)
    }
    pub fn next_scene_id(&self) -> Result<String> {
        let highest: i64 = self
            .connection
            .prepare_cached("SELECT COALESCE(MAX(CAST(substr(id,3) AS INTEGER)),0) FROM content_records WHERE kind='scene'")?
            .query_row([], |r| r.get(0))?;
        let retired = self.document("retired-scenes")?;
        let retired_max = retired["records"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| {
                v["id"]
                    .as_str()
                    .and_then(crate::maintenance::state::scene_number)
            })
            .max()
            .unwrap_or(0);
        let highest = (highest as u64).max(retired_max);
        if highest >= 9_007_199_254_740_991 {
            return Err(ApiError::invalid("场景编号已用尽"));
        }
        Ok(format!("sc{:03}", highest + 1))
    }
    pub fn default_outfit_id(&self, character: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .prepare_cached(
                "SELECT id FROM content_records WHERE kind='outfit' AND deleted=0 AND character_id=?1
                 AND json_extract(payload,'$.outfit.default')=1 ORDER BY sort_order,id LIMIT 1",
            )?
            .query_row([character], |row| row.get(0))
            .optional()?)
    }

    pub fn character_bundle(&self, id: &str) -> Result<Value> {
        let transaction = self.connection.unchecked_transaction()?;
        let mut character = self.get("character", id)?;
        let mut popular = character
            .data
            .get_mut("popular")
            .map(Value::take)
            .unwrap_or_default();
        let mut statement = self.connection.prepare_cached("SELECT payload FROM content_records WHERE kind='outfit' AND character_id=?1 AND deleted=0 ORDER BY sort_order,id")?;
        let outfits = statement
            .query_map([id], |row| {
                let mut data = json_column(row, 0)?;
                Ok((data["characterId"] == id)
                    .then(|| data.get_mut("outfit").map(Value::take).unwrap_or_default()))
            })?
            .filter_map(|item| item.transpose())
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if popular.is_object() {
            popular["outfits"] = outfits.into();
        }
        let blueprints = self.blueprint_rows(id)?;
        // Move owned JSON bodies into the envelope instead of cloning them through json!.
        let mut value = json!({"ok":true,"version":self.version()?,"profile":null,"character":null,"blueprints":null});
        value["profile"] = character
            .data
            .get_mut("profile")
            .map(Value::take)
            .unwrap_or_default();
        value["character"] = popular;
        value["blueprints"] = Value::Array(blueprints);
        transaction.commit()?;
        Ok(value)
    }

    /// Zero-DOM character bundle lookup for HTTP responses: extracts `profile`,
    /// `popular`, matching outfits, and blueprints as validated `RawValue` slices
    /// without building intermediate `serde_json::Value` DOM trees.
    pub fn character_bundle_raw(&self, id: &str) -> Result<RawCharacterBundle> {
        validation::key("character", id)?;
        let transaction = self.connection.unchecked_transaction()?;
        let raw_payload: Option<String> = self
            .connection
            .prepare_cached(
                "SELECT payload FROM content_records WHERE kind='character' AND id=?1 AND deleted=0",
            )?
            .query_row([id], |row| row.get(0))
            .optional()?;
        let Some(raw_payload) = raw_payload else {
            return Err(ApiError::new(404, "CATALOG_NOT_FOUND", "记录不存在或已下架"));
        };
        let parsed: BundleCharacterPayload<'_> = serde_json::from_str(&raw_payload)?;
        let profile = parsed
            .profile
            .map(ToOwned::to_owned)
            .unwrap_or_else(raw_null);

        let mut outfit_stmt = self.connection.prepare_cached(
            "SELECT payload FROM content_records WHERE kind='outfit' AND character_id=?1 AND deleted=0 ORDER BY sort_order,id",
        )?;
        let mut outfit_rows = outfit_stmt.query([id])?;
        let mut outfits = Vec::new();
        while let Some(row) = outfit_rows.next()? {
            let row_raw = text_column(row, 0)?;
            let parsed_outfit: BundleOutfitPayload<'_> = serde_json::from_str(row_raw)?;
            if parsed_outfit.character_id.as_ref().and_then(MaybeStr::as_str) == Some(id) {
                outfits.push(
                    parsed_outfit
                        .outfit
                        .map(|r| r.get().to_owned())
                        .unwrap_or_else(|| "null".to_owned()),
                );
            }
        }
        drop(outfit_rows);
        drop(outfit_stmt);

        let character = match parsed.popular {
            Some(raw_pop) => inject_outfits_into_popular_raw(raw_pop.get(), &outfits)?,
            None => raw_null(),
        };

        let mut bp_stmt = self.connection.prepare_cached(
            "SELECT payload FROM content_records WHERE kind='blueprint' AND character_id=?1 AND deleted=0 ORDER BY sort_order,id",
        )?;
        let blueprints = bp_stmt
            .query_map([id], |row| {
                let raw: String = row.get(0)?;
                serde_json::value::RawValue::from_string(raw).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(bp_stmt);

        let version = self.version()?;
        transaction.commit()?;
        Ok(RawCharacterBundle {
            ok: true,
            version,
            profile,
            character,
            blueprints,
        })
    }

    /// Returns only the relationshipGraph relevant to a single character
    /// (~10 KB) instead of requiring clients to download the 8+ MB characters.json.
    pub fn character_relations(&self, id: &str) -> Result<Value> {
        let raw = self.character_relations_raw(id)?;
        let graph = match raw.graph {
            Some(g) => serde_json::from_str::<Value>(g.get())?,
            None => Value::Null,
        };
        Ok(json!({
            "ok": raw.ok,
            "version": raw.version,
            "characterId": raw.character_id,
            "ownerId": raw.owner_id,
            "hasGraph": raw.has_graph,
            "graph": graph,
        }))
    }

    /// Zero-DOM character relationshipGraph lookup: extracts `$.profile.relationshipGraph`
    /// and scalar identity fields directly in SQLite instead of parsing the entire 10-51 KB
    /// character payload into a `serde_json::Value` tree.
    pub fn character_relations_raw(&self, id: &str) -> Result<RawRelations> {
        validation::key("character", id)?;
        let transaction = self.connection.unchecked_transaction()?;
        let version = self.version()?;
        let self_row: Option<(
            Option<String>,
            String,
            String,
            String,
            String,
            String,
            String,
        )> = self
            .connection
            .prepare_cached(
                "SELECT json_extract(payload, '$.profile.relationshipGraph'),
                        COALESCE(json_extract(payload, '$.profile.source'), ''),
                        COALESCE(json_extract(payload, '$.popular.franchise'), ''),
                        COALESCE(json_extract(payload, '$.profile.name'), ''),
                        COALESCE(json_extract(payload, '$.popular.originalName'), ''),
                        COALESCE(json_extract(payload, '$.profile.alias'), ''),
                        COALESCE(json_extract(payload, '$.popular.aliases'), '')
                 FROM content_records
                 WHERE kind='character' AND id=?1 AND deleted=0",
            )?
            .query_row([id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })
            .optional()?;
        let Some((own_graph, raw_source, raw_franchise, raw_name, raw_orig, raw_alias, raw_aliases)) =
            self_row
        else {
            return Err(ApiError::new(404, "CATALOG_NOT_FOUND", "记录不存在或已下架"));
        };
        if let Some(graph_str) = own_graph
            && graph_str.trim_start().starts_with('{')
            && let Ok(raw_graph) = serde_json::value::RawValue::from_string(graph_str)
        {
            transaction.commit()?;
            return Ok(RawRelations {
                ok: true,
                version,
                character_id: id.to_owned(),
                owner_id: Some(id.to_owned()),
                has_graph: true,
                graph: Some(raw_graph),
            });
        }

        let source = raw_source.trim().to_lowercase();
        let franchise = raw_franchise.trim().to_lowercase();
        let mut names = vec![id.to_lowercase()];
        for candidate in [raw_name.as_str(), raw_orig.as_str()] {
            let norm = candidate.trim().to_lowercase();
            if !norm.is_empty() && !names.contains(&norm) {
                names.push(norm);
            }
        }
        append_json_string_array_lower(&mut names, &raw_alias);
        append_json_string_array_lower(&mut names, &raw_aliases);

        let mut stmt = self.connection.prepare_cached(
            "SELECT id, json_extract(payload, '$.profile.relationshipGraph'),
                    COALESCE(json_extract(payload, '$.profile.source'), ''),
                    COALESCE(json_extract(payload, '$.popular.franchise'), '')
             FROM content_records
             WHERE kind='character' AND deleted=0
               AND json_type(payload, '$.profile.relationshipGraph') = 'object'
             ORDER BY sort_order, id",
        )?;
        let mut rows = stmt.query([])?;
        let mut matched: Option<(String, String)> = None;
        let mut work_fallback: Option<(String, String)> = None;
        while let Some(row) = rows.next()? {
            let raw = text_column(row, 1)?;
            let Ok(graph) = serde_json::from_str::<LightRelationshipGraph<'_>>(raw) else {
                continue;
            };
            let row_source = text_column(row, 2)?;
            let row_franchise = text_column(row, 3)?;
            let graph_work = graph
                .work
                .as_ref()
                .and_then(MaybeStr::as_str)
                .unwrap_or("")
                .trim()
                .to_lowercase();
            let same_work = (!source.is_empty()
                && (row_source.trim().eq_ignore_ascii_case(&source) || graph_work == source))
                || (!franchise.is_empty()
                    && (row_franchise.trim().eq_ignore_ascii_case(&franchise)
                        || graph_work == franchise));
            let mentions_person = graph.people.as_ref().is_some_and(|people| {
                people.iter().any(|person| {
                    let pid = person
                        .id
                        .as_ref()
                        .and_then(MaybeStr::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_lowercase();
                    let pname = person
                        .name
                        .as_ref()
                        .and_then(MaybeStr::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_lowercase();
                    if (!pid.is_empty() && names.contains(&pid))
                        || (!pname.is_empty() && names.contains(&pname))
                    {
                        return true;
                    }
                    person.aliases.as_ref().is_some_and(|aliases| {
                        aliases.iter().filter_map(MaybeStr::as_str).any(|alias| {
                            let norm = alias.trim().to_lowercase();
                            !norm.is_empty() && names.contains(&norm)
                        })
                    })
                })
            });
            if mentions_person && same_work {
                matched = Some((row.get(0)?, raw.to_owned()));
                break;
            }
            if matched.is_none() && mentions_person {
                matched = Some((row.get(0)?, raw.to_owned()));
            } else if work_fallback.is_none() && same_work {
                work_fallback = Some((row.get(0)?, raw.to_owned()));
            }
        }
        drop(rows);
        drop(stmt);
        transaction.commit()?;
        if let Some((owner_id, raw_graph)) = matched.or(work_fallback)
            && let Ok(graph) = serde_json::value::RawValue::from_string(raw_graph)
        {
            Ok(RawRelations {
                ok: true,
                version,
                character_id: id.to_owned(),
                owner_id: Some(owner_id),
                has_graph: true,
                graph: Some(graph),
            })
        } else {
            Ok(RawRelations {
                ok: true,
                version,
                character_id: id.to_owned(),
                owner_id: None,
                has_graph: false,
                graph: None,
            })
        }
    }
    pub fn projection(&self, name: &str) -> Result<Option<Value>> {
        let transaction = self.connection.unchecked_transaction()?;
        let value = self.projection_owned(name)?;
        transaction.commit()?;
        Ok(value)
    }

    pub fn projection_json_bytes(&self, name: &str) -> Result<Option<Vec<u8>>> {
        let transaction = self.connection.unchecked_transaction()?;
        let bytes = self.projection_bytes(name)?;
        transaction.commit()?;
        Ok(bytes)
    }

    /// Streams raw JSON bytes directly from SQLite for HTTP projections, avoiding
    /// intermediate `serde_json::Value` DOM construction and re-serialization.
    pub(super) fn projection_bytes(&self, name: &str) -> Result<Option<Vec<u8>>> {
        if [
            "character-chat.json",
            "character-chat-directory.json",
            "character-drawing.json",
        ]
        .contains(&name)
        {
            let sql = if name == "character-chat-directory.json" {
                "SELECT json_object('id', payload->>'$.profile.id',
                    'portrait', json_object('image', payload->>'$.profile.portrait.image'),
                    'source', payload->>'$.profile.source', 'alias', payload->'$.profile.alias',
                    'franchise', payload->>'$.popular.franchise', 'aliases', payload->'$.popular.aliases',
                    'originalName', payload->>'$.popular.originalName')
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            } else if name == "character-chat.json" {
                "SELECT json_object(
                    'id', payload->>'$.profile.id', 'name', payload->>'$.profile.name',
                    'bg_story', payload->>'$.profile.bg_story', 'personality', payload->'$.profile.personality',
                    'likes', payload->'$.profile.likes', 'speech', payload->>'$.profile.speech',
                    'identity', payload->'$.profile.identity', 'portrait', payload->'$.profile.portrait',
                    'source', payload->>'$.profile.source', 'alias', payload->'$.profile.alias',
                    'franchise', payload->>'$.popular.franchise', 'aliases', payload->'$.popular.aliases',
                    'originalName', payload->>'$.popular.originalName')
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            } else {
                "SELECT CASE WHEN payload->>'$.profile.type' = 'popular'
                    THEN json_object('id', payload->>'$.profile.id', 'accent_color', payload->>'$.profile.accent_color')
                    ELSE payload->'$.profile' END
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            };
            let mut query = self.connection.prepare_cached(sql)?;
            return Ok(Some(join_json_array(&mut query, [], b"[", b"]")?));
        }
        if name == "character-archive.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload FROM content_records
                 WHERE kind='character' AND deleted=0
                 ORDER BY sort_order,id",
            )?;
            let raw_payloads: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let encoded_items: Vec<Option<Vec<u8>>> = raw_payloads
                .par_iter()
                .map(|raw| -> Result<Option<Vec<u8>>> {
                    let parsed: ArchiveRecordPayload<'_> = serde_json::from_str(raw)?;
                    let Some(profile) = parsed.profile else {
                        return Ok(None);
                    };
                    strip_relationship_graph_bytes(profile.get())
                })
                .collect::<Result<Vec<_>>>()?;
            let total_len: usize = encoded_items.iter().flatten().map(|v| v.len() + 1).sum();
            let mut out = Vec::with_capacity(total_len + 2);
            out.push(b'[');
            let mut first = true;
            for item in encoded_items.into_iter().flatten() {
                if !first {
                    out.push(b',');
                }
                first = false;
                out.extend_from_slice(&item);
            }
            out.push(b']');
            return Ok(Some(out));
        }
        if name == "popular-directory.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload FROM content_records
                 WHERE kind='character' AND deleted=0
                 ORDER BY sort_order,id",
            )?;
            let raw_payloads: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let encoded_items: Vec<Option<Vec<u8>>> = raw_payloads
                .par_iter()
                .map(|raw| -> Result<Option<Vec<u8>>> {
                    let parsed: DirectoryRecordPayload<'_> = serde_json::from_str(raw)?;
                    let Some(pop) = parsed.popular else {
                        return Ok(None);
                    };
                    let portrait_pending = parsed
                        .profile
                        .and_then(|p| p.portrait)
                        .and_then(|p| p.image)
                        .is_some_and(|img| img == "../assets/characters/portrait-pending.svg");
                    let out = DirectoryOutput {
                        id: pop.id,
                        display_name: pop.display_name,
                        original_name: pop.original_name,
                        franchise: pop.franchise,
                        aliases: pop.aliases,
                        character_tokens: pop.character_tokens,
                        portrait_pending,
                    };
                    Ok(Some(serde_json::to_vec(&out)?))
                })
                .collect::<Result<Vec<_>>>()?;
            let mut out = Vec::with_capacity(encoded_items.len().saturating_mul(256) + 2);
            out.push(b'[');
            let mut first = true;
            for item in encoded_items.into_iter().flatten() {
                if !first {
                    out.push(b',');
                }
                first = false;
                out.extend_from_slice(&item);
            }
            out.push(b']');
            return Ok(Some(out));
        }
        if name == "characters.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload->'$.profile' FROM content_records
                 WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile') IS NOT NULL
                 ORDER BY sort_order,id",
            )?;
            return Ok(Some(join_json_array(&mut statement, [], b"[", b"]")?));
        }
        if name == "scene-blueprints.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload FROM content_records WHERE kind='blueprint' AND deleted=0 ORDER BY sort_order,id",
            )?;
            return Ok(Some(join_json_array(
                &mut statement,
                [],
                br#"{"version":2,"blueprints":["#,
                b"]}",
            )?));
        }
        if name == "popular-characters.json" {
            let mut outfits = std::collections::HashMap::<String, Vec<String>>::new();
            {
                let mut statement = self.connection.prepare_cached(
                    "SELECT COALESCE(NULLIF(character_id,''), payload->>'$.characterId'), payload->'$.outfit' FROM content_records
                     WHERE kind='outfit' AND deleted=0 ORDER BY sort_order,id",
                )?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    let char_id: String = row.get(0)?;
                    let outfit_json: String = row.get(1)?;
                    outfits.entry(char_id).or_default().push(outfit_json);
                }
            }
            let mut statement = self.connection.prepare_cached(
                "SELECT id, payload->'$.popular',
                    CASE WHEN payload->>'$.profile.portrait.image'='../assets/characters/portrait-pending.svg'
                        THEN 1 ELSE 0 END
                 FROM content_records
                 WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular') IS NOT NULL
                 ORDER BY sort_order,id",
            )?;
            let mut out = Vec::with_capacity(1024 * 1024);
            out.extend_from_slice(br#"{"version":1,"characters":["#);
            let mut rows = statement.query([])?;
            let mut first = true;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let popular_raw = text_column(row, 1)?.trim();
                let portrait_pending: bool = row.get::<_, i64>(2)? != 0;
                let char_outfits = outfits.remove(&id).unwrap_or_default();
                if !first {
                    out.push(b',');
                }
                first = false;
                if popular_raw.starts_with('{')
                    && popular_raw.ends_with('}')
                    && !popular_raw.contains("\"portraitPending\"")
                    && !popular_raw.contains("\"outfits\"")
                {
                    let inner = &popular_raw[..popular_raw.len() - 1];
                    out.extend_from_slice(inner.as_bytes());
                    if inner.trim_end().len() > 1 {
                        out.push(b',');
                    }
                    out.extend_from_slice(if portrait_pending {
                        br#""portraitPending":true,"outfits":["#
                    } else {
                        br#""portraitPending":false,"outfits":["#
                    });
                    for (idx, outfit_json) in char_outfits.iter().enumerate() {
                        if idx > 0 {
                            out.push(b',');
                        }
                        out.extend_from_slice(outfit_json.as_bytes());
                    }
                    out.extend_from_slice(b"]}");
                } else {
                    let mut value: Value = serde_json::from_str(popular_raw)?;
                    value["portraitPending"] = portrait_pending.into();
                    let parsed_outfits = char_outfits
                        .iter()
                        .map(|raw| serde_json::from_str::<Value>(raw))
                        .collect::<serde_json::Result<Vec<_>>>()?;
                    value["outfits"] = Value::Array(parsed_outfits);
                    serde_json::to_writer(&mut out, &value)?;
                }
            }
            out.extend_from_slice(b"]}");
            return Ok(Some(out));
        }
        if [
            "curation.json",
            "tags.json",
            "loras.json",
            "prompt-pinned-scenes.json",
            "retired-scenes.json",
        ]
        .contains(&name)
        {
            let id = name.trim_end_matches(".json");
            validation::key("document", id)?;
            let raw: Option<String> = self
                .connection
                .prepare_cached(
                    "SELECT payload FROM content_records WHERE kind='document' AND id=?1 AND deleted=0",
                )?
                .query_row([id], |r| r.get(0))
                .optional()?;
            let raw = raw.ok_or_else(|| ApiError::new(404, "CATALOG_NOT_FOUND", "记录不存在或已下架"))?;
            return Ok(Some(raw.into_bytes()));
        }
        if [
            "scenes.json",
            "scenes-nene.json",
            "scenes-natsume.json",
            "scenes-shared.json",
            "scenes-core.json",
        ]
        .contains(&name)
        {
            let character = match name {
                "scenes-nene.json" => Some("nene"),
                "scenes-natsume.json" => Some("natsume"),
                "scenes-shared.json" => Some("triad"),
                _ => None,
            };
            if let Some(character) = character {
                let mut statement = self.connection.prepare_cached(
                    "SELECT json_set(payload, '$.sortOrder', sort_order, '$.createdAt', created_at, '$.updatedAt', updated_at)
                     FROM content_records WHERE kind='scene' AND deleted=0 AND character_id=?1 ORDER BY sort_order,id",
                )?;
                return Ok(Some(join_json_array(&mut statement, [character], b"[", b"]")?));
            } else if name == "scenes-core.json" {
                let core = match self
                    .document("curation")?
                    .get_mut("personaCoreSceneIds")
                    .map(Value::take)
                {
                    Some(Value::Array(values)) => values,
                    _ => Vec::new(),
                };
                let mut statement = self.connection.prepare_cached(
                    "SELECT json_set(payload, '$.sortOrder', sort_order, '$.createdAt', created_at, '$.updatedAt', updated_at)
                     FROM content_records WHERE kind='scene' AND deleted=0
                     AND id IN (SELECT value FROM json_each(?1) WHERE type='text')
                     ORDER BY sort_order,id",
                )?;
                return Ok(Some(join_json_array(
                    &mut statement,
                    [serde_json::to_string(&core)?],
                    b"[",
                    b"]",
                )?));
            } else {
                let mut statement = self.connection.prepare_cached(
                    "SELECT json_set(payload, '$.sortOrder', sort_order, '$.createdAt', created_at, '$.updatedAt', updated_at)
                     FROM content_records WHERE kind='scene' AND deleted=0 ORDER BY sort_order,id",
                )?;
                return Ok(Some(join_json_array(&mut statement, [], b"[", b"]")?));
            }
        }
        self.projection_owned(name)?
            .map(|value| serde_json::to_vec(&value).map_err(ApiError::from))
            .transpose()
    }
    pub(super) fn projection_owned(&self, name: &str) -> Result<Option<Value>> {
        if ["character-chat.json", "character-chat-directory.json", "character-drawing.json"].contains(&name) {
            let sql = if name == "character-chat-directory.json" {
                "SELECT json_object('id', payload->>'$.profile.id',
                    'portrait', json_object('image', payload->>'$.profile.portrait.image'),
                    'source', payload->>'$.profile.source', 'alias', payload->'$.profile.alias',
                    'franchise', payload->>'$.popular.franchise', 'aliases', payload->'$.popular.aliases',
                    'originalName', payload->>'$.popular.originalName')
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            } else if name == "character-chat.json" {
                "SELECT json_object(
                    'id', payload->>'$.profile.id', 'name', payload->>'$.profile.name',
                    'bg_story', payload->>'$.profile.bg_story', 'personality', payload->'$.profile.personality',
                    'likes', payload->'$.profile.likes', 'speech', payload->>'$.profile.speech',
                    'identity', payload->'$.profile.identity', 'portrait', payload->'$.profile.portrait',
                    'source', payload->>'$.profile.source', 'alias', payload->'$.profile.alias',
                    'franchise', payload->>'$.popular.franchise', 'aliases', payload->'$.popular.aliases',
                    'originalName', payload->>'$.popular.originalName')
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            } else {
                "SELECT CASE WHEN payload->>'$.profile.type' = 'popular'
                    THEN json_object('id', payload->>'$.profile.id', 'accent_color', payload->>'$.profile.accent_color')
                    ELSE payload->'$.profile' END
                 FROM content_records WHERE kind='character' AND deleted=0
                    AND json_type(payload,'$.profile.id')='text' ORDER BY sort_order,id"
            };
            let mut query = self.connection.prepare(sql)?;
            let profiles = query.query_map([], |row| json_column(row, 0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(Some(Value::Array(profiles)));
        }
        if name == "character-archive.json" {
            // The bookshelf and biography never read the relationship atlas.
            let mut query = self.connection.prepare(
                "SELECT json_remove(payload->'$.profile', '$.relationshipGraph')
                 FROM content_records WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile')='object'
                 ORDER BY sort_order,id",
            )?;
            let profiles = query
                .query_map([], |row| json_column(row, 0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(Some(Value::Array(profiles)));
        }
        if name == "popular-directory.json" {
            let mut statement = self.connection.prepare(
                "SELECT json_object(
                    'id', payload->>'$.popular.id', 'displayName', payload->>'$.popular.displayName',
                    'originalName', payload->>'$.popular.originalName', 'franchise', payload->>'$.popular.franchise',
                    'aliases', payload->'$.popular.aliases', 'characterTokens', payload->'$.popular.characterTokens',
                    'portraitPending', json(CASE WHEN payload->>'$.profile.portrait.image'='../assets/characters/portrait-pending.svg'
                        THEN 'true' ELSE 'false' END))
                 FROM content_records WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object'
                 ORDER BY sort_order,id",
            )?;
            let rows = statement
                .query_map([], |row| json_column(row, 0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(Some(Value::Array(rows)));
        }
        if name == "scene-titles.json" {
            let mut statement = self.connection.prepare(
                "SELECT id,title FROM content_records WHERE kind='scene' AND deleted=0 ORDER BY sort_order,id",
            )?;
            let rows = statement
                .query_map([], |row| {
                    Ok(json!({"id": text_column(row, 0)?, "title": text_column(row, 1)?}))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(Some(Value::Array(rows)));
        }
        if name == "tags-dictionary.json" {
            let tags = self.document("tags")?;
            let policy = self.document("tag-dictionary-policy")?;
            return Ok(Some(
                crate::tags::dictionary(
                    tags.as_array()
                        .ok_or_else(|| ApiError::invalid("标签库无效"))?,
                    &policy,
                )
                .map_err(|e| ApiError::invalid(e.message))?,
            ));
        }
        if name == "characters.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload->'$.profile' FROM content_records
                 WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile') IS NOT NULL
                 ORDER BY sort_order,id",
            )?;
            let raw = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(Some(Value::Array(parse_json_rows_parallel(raw)?)));
        }
        if name == "popular-characters.json" {
            let raw_outfits: Vec<(String, String)> = {
                let mut statement = self.connection.prepare_cached(
                    "SELECT COALESCE(NULLIF(character_id,''), payload->>'$.characterId'), payload->'$.outfit' FROM content_records
                     WHERE kind='outfit' AND deleted=0 ORDER BY sort_order,id",
                )?;
                statement
                    .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            let parsed_outfits: Vec<(String, Value)> = raw_outfits
                .into_par_iter()
                .map(|(char_id, raw)| -> Result<(String, Value)> {
                    Ok((char_id, serde_json::from_str(&raw)?))
                })
                .collect::<Result<Vec<_>>>()?;
            let mut outfits = std::collections::HashMap::<String, Vec<Value>>::new();
            for (char_id, outfit) in parsed_outfits {
                outfits.entry(char_id).or_default().push(outfit);
            }
            let raw_chars: Vec<(String, String, bool)> = {
                let mut statement = self.connection.prepare_cached(
                    "SELECT id, payload->'$.popular',
                        CASE WHEN payload->>'$.profile.portrait.image'='../assets/characters/portrait-pending.svg'
                            THEN 1 ELSE 0 END
                     FROM content_records
                     WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular') IS NOT NULL
                     ORDER BY sort_order,id",
                )?;
                statement
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)? != 0,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            let parsed_chars: Vec<(String, Value, bool)> = raw_chars
                .into_par_iter()
                .map(|(id, raw, pending)| -> Result<(String, Value, bool)> {
                    Ok((id, serde_json::from_str(&raw)?, pending))
                })
                .collect::<Result<Vec<_>>>()?;
            let characters: Vec<Value> = parsed_chars
                .into_iter()
                .map(|(id, mut value, portrait_pending)| {
                    value["portraitPending"] = portrait_pending.into();
                    value["outfits"] = outfits.remove(&id).unwrap_or_default().into();
                    value
                })
                .collect();
            let mut value = json!({"version":1,"characters":null});
            value["characters"] = Value::Array(characters);
            return Ok(Some(value));
        }
        if name == "scene-blueprints.json" {
            let mut statement = self.connection.prepare_cached(
                "SELECT payload FROM content_records WHERE kind='blueprint' AND deleted=0 ORDER BY sort_order,id",
            )?;
            let raw = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut value = json!({"version":2,"blueprints":null});
            value["blueprints"] = Value::Array(parse_json_rows_parallel(raw)?);
            return Ok(Some(value));
        }
        if [
            "curation.json",
            "tags.json",
            "loras.json",
            "prompt-pinned-scenes.json",
            "retired-scenes.json",
        ]
        .contains(&name)
        {
            return Ok(Some(self.document(name.trim_end_matches(".json"))?));
        }
        if [
            "scenes.json",
            "scenes-nene.json",
            "scenes-natsume.json",
            "scenes-shared.json",
            "scenes-core.json",
            "scenes-index.json",
        ]
        .contains(&name)
        {
            let core = match self
                .document("curation")?
                .get_mut("personaCoreSceneIds")
                .map(Value::take)
            {
                Some(Value::Array(values)) => values,
                _ => Vec::new(),
            };
            if name == "scenes-index.json" {
                // Lite directory loads need metadata, never prompt/story bodies.
                let mut statement = self.connection.prepare(
                    "SELECT id,character_id,sort_order,created_at,updated_at FROM content_records
                     WHERE kind='scene' AND deleted=0 ORDER BY sort_order,id",
                )?;
                let mut rows = statement.query([])?;
                let mut ids = Vec::new();
                let mut metadata = serde_json::Map::new();
                let mut counts = [0; 3];
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    let character = text_column(row, 1)?;
                    if let Some(index) = ["nene", "natsume", "triad"]
                        .iter()
                        .position(|c| *c == character)
                    {
                        counts[index] += 1;
                    }
                    metadata.insert(id.clone(), json!({"sortOrder":row.get::<_,i64>(2)?,"createdAt":optional_text_column(row,3)?,"updatedAt":optional_text_column(row,4)?}));
                    ids.push(id);
                }
                let mut shards = serde_json::Map::new();
                for (key, count) in ["nene", "natsume", "shared"].into_iter().zip(counts) {
                    shards.insert(
                        key.into(),
                        json!({"file":format!("scenes-{key}.json"),"count":count}),
                    );
                }
                let mut value = json!({"version":2,"total":ids.len(),"shards":null,"tiers":{"core":null},"orderedIds":null,"metadata":null});
                value["shards"] = Value::Object(shards);
                value["tiers"]["core"] = Value::Array(core);
                value["orderedIds"] = Value::Array(ids.into_iter().map(Value::String).collect());
                value["metadata"] = Value::Object(metadata);
                return Ok(Some(value));
            }
            let character = match name {
                "scenes-nene.json" => Some("nene"),
                "scenes-natsume.json" => Some("natsume"),
                "scenes-shared.json" => Some("triad"),
                _ => None,
            };
            // Indexed shard predicates run before payload decoding. All supported writes
            // derive character_id from the scene's char field in write::put.
            let scenes = if let Some(character) = character {
                let mut statement = self.connection.prepare(
                    "SELECT payload,sort_order,created_at,updated_at FROM content_records WHERE kind='scene'
                     AND deleted=0 AND character_id=?1 ORDER BY sort_order,id"
                )?;
                statement
                    .query_map([character], scene_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            } else if name == "scenes-core.json" {
                let mut statement = self.connection.prepare(
                    "SELECT payload,sort_order,created_at,updated_at FROM content_records WHERE kind='scene' AND deleted=0
                     AND id IN (SELECT value FROM json_each(?1) WHERE type='text')
                     ORDER BY sort_order,id"
                )?;
                // Materialize membership once; duplicates still select one row, only strings match.
                statement
                    .query_map([serde_json::to_string(&core)?], scene_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            } else {
                let mut statement = self.connection.prepare(
                    "SELECT payload,sort_order,created_at,updated_at FROM content_records WHERE kind='scene'
                     AND deleted=0 ORDER BY sort_order,id",
                )?;
                statement
                    .query_map([], scene_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            return Ok(Some(Value::Array(scenes)));
        }
        Ok(None)
    }
}
pub(super) use huiyu_desktop_protocol::catalog::projected_file;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inject_outfits_into_popular_raw_matches_dom_across_edge_cases() {
        let outfits = vec![
            r#"{"id":"uniform","label":"校服"}"#.to_owned(),
            r#"{"id":"casual","label":"便服"}"#.to_owned(),
        ];

        // 1. Fast path: normal popular object without outfits key
        let pop = r#"{"id":"nene","franchise":"yuzusoft"}"#;
        let fast = inject_outfits_into_popular_raw(pop, &outfits).unwrap();
        let v_fast: Value = serde_json::from_str(fast.get()).unwrap();
        assert_eq!(v_fast["id"], "nene");
        assert_eq!(v_fast["outfits"].as_array().unwrap().len(), 2);
        assert_eq!(v_fast["outfits"][0]["id"], "uniform");

        // 2. Empty object `{}`
        let empty = inject_outfits_into_popular_raw("{}", &outfits).unwrap();
        let v_empty: Value = serde_json::from_str(empty.get()).unwrap();
        assert_eq!(v_empty["outfits"].as_array().unwrap().len(), 2);

        // 3. Fallback path: pre-existing `outfits` key gets replaced
        let dup = r#"{"id":"nene","outfits":[{"id":"old"}]}"#;
        let replaced = inject_outfits_into_popular_raw(dup, &outfits).unwrap();
        let v_rep: Value = serde_json::from_str(replaced.get()).unwrap();
        assert_eq!(v_rep["outfits"].as_array().unwrap().len(), 2);
        assert_eq!(v_rep["outfits"][1]["id"], "casual");

        // 4. Non-object popular stays unchanged
        let non_obj = inject_outfits_into_popular_raw("null", &outfits).unwrap();
        assert_eq!(non_obj.get(), "null");
    }

    #[test]
    fn strip_relationship_graph_bytes_fast_path_and_fallback_match() {
        let plain = r#"{"id":"meguru","name":"因幡巡"}"#;
        let out_plain = strip_relationship_graph_bytes(plain).unwrap().unwrap();
        assert_eq!(std::str::from_utf8(&out_plain).unwrap(), plain);

        let with_graph = r#"{"id":"nene","relationshipGraph":{"work":"s"},"name":"绫地宁宁"}"#;
        let out_graph = strip_relationship_graph_bytes(with_graph).unwrap().unwrap();
        let v: Value = serde_json::from_slice(&out_graph).unwrap();
        assert_eq!(v["id"], "nene");
        assert_eq!(v["name"], "绫地宁宁");
        assert!(v.get("relationshipGraph").is_none());

        assert!(strip_relationship_graph_bytes("null").unwrap().is_none());
    }
}
