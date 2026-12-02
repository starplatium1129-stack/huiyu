use super::*;
use huiyu_core::search_semantics::{
    TermGroup, all_expanded_terms, expand_query, extract_snippet, normalize_query, score_text,
};
use regex::Regex;
use std::{borrow::Cow, sync::LazyLock};

pub(super) const CHUNKED_ARCHIVE: &str = "huiyu-chat-archive-chunks-v1";

// Only public text contributes to scores, counts and snippets. Clipping first
// could expose the middle of a data URI or credential without its prefix.
static PRIVATE_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?ix)
    data:[^\s,<>]*,[a-z0-9+/_=%-]*(?:[\r\n]+[\x20\t]*[a-z0-9+/_=-]+)*
    | (?:bearer|basic)\s+[a-z0-9+/_.=~-]+
    | (?:authorization|(?:api|access|refresh|session|aics)[_\x20-]?(?:key|token)|client[_\x20-]?secret|password|passwd|secret|token|令牌|密钥|密码)
      ["']?(?:\s*[:=：＝]\s*|\s+(?:is\s+)?|[是为]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic)\s+)?[^\s,;，；"'<>]+)
    | (?:sk[-_]|github_pat_|gh[pousr]_|glpat-|hf_|xox[baprs]-|AKIA|ASIA|AIza)[a-z0-9_.=-]+
    | [a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]+
    | "(?:file://|[a-z]:[/\\]|[/\\]|(?:~|\.{1,2})[/\\])[^"\r\n]*"
    | '(?:file://|[a-z]:[/\\]|[/\\]|(?:~|\.{1,2})[/\\])[^'\r\n]*'
    | (?:file://|[a-z]:[/\\]|\\\\|//|(?:~|\.{1,2}|\$home|%[a-z_]+%)[/\\]
       | /(?:users|home|tmp|var|mnt|volumes|private|opt|etc|usr|work|workspace|appdata)[/\\]
       | (?:runtime|workspaces|assets|dataset|appdata)[/\\]
       | (?:^|[^\p{L}\p{N}_./-])[/\\][^\s"'<>|，。！？；,;）)】])
       (?:[^\r\n"'<>|，。！？；,;）)】]*?\.[a-z0-9]{1,16}(?:$|[\s"'<>|，。！？；,;）)】])
         |[^\s"'<>|，。！？；,;）)】]*)
    | (?:[\p{L}\p{N}_.-]+\\)+[\p{L}\p{N}_.-]+
    | (?:[\p{L}\p{N}_.-]+/)+[\p{L}\p{N}_.-]+\.[a-z0-9]{1,16}
    | [a-z0-9+/_=-]{32,}
"#).expect("valid private-text patterns")
});

pub(super) fn safe_character(id: &str) -> bool {
    // User-created cards have a public SHA-256 ID, not a credential.
    let card = id
        .strip_prefix("card-")
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    id.chars().count() <= 160
        && !id.chars().any(char::is_control)
        && !id.contains(['/', '\\'])
        && (card || !PRIVATE_TEXT.is_match(id))
}

pub(super) fn accepts_character(filter: &str, character: &str) -> bool {
    filter.is_empty()
        || character.eq_ignore_ascii_case(filter)
        || (!character.is_ascii() && character.to_lowercase() == filter)
}

pub(super) fn public_text<'a>(
    character: &str,
    item: &Value,
    text: &'a str,
) -> Option<Cow<'a, str>> {
    if !safe_character(character)
        || super::credential(item)
        || wrapped(text).is_some_and(|v| super::credential(&v))
    {
        return None;
    }
    Some(PRIVATE_TEXT.replace_all(text, " "))
}

fn timestamp(item: &Value) -> i64 {
    ["timestamp", "updatedAt", "createdAt"]
        .iter()
        .find_map(|key| {
            let value = &item[*key];
            value
                .as_i64()
                .or_else(|| {
                    let text = value.as_str()?;
                    text.parse::<i64>().ok().or_else(|| {
                        chrono::DateTime::parse_from_rfc3339(text)
                            .ok()
                            .map(|t| t.timestamp_millis())
                    })
                })
                .filter(|t| *t > 0)
        })
        .unwrap_or_default()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    source: &'static str,
    character_id: String,
    role: &'static str,
    snippet: String,
    timestamp: i64,
    score: f64,
}

struct Search {
    groups: Vec<TermGroup>,
    filters: chat_search::Filters,
    character: String,
    limit: usize,
    now: i64,
    total: usize,
    hits: Vec<Hit>,
}

impl EntryVisitor for Search {
    fn accepts(&self, character: &str) -> bool {
        accepts_character(&self.character, character)
    }

    fn entry(&mut self, source: &'static str, character: &str, item: &Value, text: &str) {
        if !self.accepts(character) {
            return;
        }
        let lower = normalize_query(text);
        let Some(mut score) = score_text(&lower, None, &self.groups) else {
            return;
        };
        let Some(clean) = public_text(character, item, text) else {
            return;
        };
        if let Cow::Owned(clean) = &clean {
            let Some(public_score) = score_text(&normalize_query(clean), None, &self.groups) else {
                return;
            };
            score = public_score;
        }
        let timestamp = timestamp(item);
        let recency = if timestamp > 0 {
            let age = self.now.saturating_sub(timestamp).max(0) as f64;
            0.5 / (1.0 + age / (30.0 * 86_400_000.0))
        } else {
            0.0
        };
        let score = score + recency + if source == "memory" { 4.0 } else { 0.0 };
        self.total += 1;
        let at = self
            .hits
            .partition_point(|h| h.score > score || (h.score == score && h.timestamp >= timestamp));
        if at < self.limit {
            let role = match (source, item["role"].as_str()) {
                ("memory", _) => "memory",
                (_, Some("user")) => "user",
                (_, Some("assistant")) => "assistant",
                (_, Some("system")) => "system",
                (_, Some("tool")) => "tool",
                ("archive", _) => "summary",
                _ => "message",
            };
            if self.hits.len() == self.limit {
                self.hits.pop();
            }
            self.hits.insert(
                at,
                Hit {
                    source,
                    character_id: character.into(),
                    role,
                    snippet: extract_snippet(&clean, &self.groups, 400),
                    timestamp,
                    score,
                },
            );
        }
    }
}

pub(super) trait EntryVisitor {
    fn accepts(&self, _character: &str) -> bool {
        true
    }
    fn entry(&mut self, source: &'static str, character: &str, item: &Value, text: &str);

    // Read only documented text fields. Never search serialized envelopes,
    // message attachments, revision maps, IDs, or other arbitrary metadata.
    fn visit(
        &mut self,
        check_cancel: &impl Fn() -> Result<()>,
        source: &'static str,
        character: &str,
        value: &Value,
        depth: usize,
    ) -> Result<()> {
        check_cancel()?;
        if depth > 16 {
            return Ok(());
        }
        match value {
            Value::String(text) => {
                if let Some(nested) = wrapped(text) {
                    self.visit(check_cancel, source, character, &nested, depth + 1)?;
                } else {
                    self.entry(source, character, value, text);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.visit(check_cancel, source, character, item, depth + 1)?;
                }
            }
            Value::Object(map) => {
                // A secret on an envelope also disqualifies its children. In a
                // collection, an unsafe entry must not suppress its safe siblings.
                if map
                    .iter()
                    .any(|(key, value)| super::credential_field(key, value))
                {
                    return Ok(());
                }
                let character = value["characterId"]
                    .as_str()
                    .or_else(|| value["character"].as_str())
                    .unwrap_or(character);
                let text = ["content", "text", "memory", "fact", "summary"]
                    .iter()
                    .find_map(|key| value[*key].as_str().filter(|s| !s.trim().is_empty()));
                if let Some(text) = text {
                    self.entry(source, character, value, text);
                }
                let mut container = false;
                for key in [
                    "byCharacter",
                    "byKey",
                    "archived",
                    "memories",
                    "items",
                    "entries",
                    "messages",
                    "summaries",
                ] {
                    if let Some(child) = map.get(key) {
                        container = true;
                        if matches!(key, "byCharacter" | "byKey" | "archived")
                            && let Some(by_id) = child.as_object()
                        {
                            for (id, entries) in by_id {
                                let id = if key == "byKey" {
                                    id.split("::").next().unwrap_or(id)
                                } else {
                                    id
                                };
                                if self.accepts(id) {
                                    self.visit(check_cancel, source, id, entries, depth + 1)?;
                                }
                            }
                        } else {
                            self.visit(check_cancel, source, character, child, depth + 1)?;
                        }
                    }
                }
                // Older exports can be a bare character-to-entries map.
                if text.is_none() && !container && character.is_empty() {
                    for (id, entries) in map {
                        if !matches!(
                            id.as_str(),
                            "version" | "revisions" | "metadata" | "settings"
                        ) && (entries.is_array() || entries.is_object())
                            && self.accepts(id)
                        {
                            self.visit(check_cancel, source, id, entries, depth + 1)?;
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

impl Search {
    fn messages(&mut self, c: &Context) -> Result<()> {
        let (sql, parameters) = self.filters.message_query(&c.db)?;
        let mut stmt = c.db.prepare_cached(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(parameters))?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let Some(id) = messages::search_character(text_column(row, 0)?) else {
                continue;
            };
            if self.accepts(&id) {
                let item = unwrap_value(records::json_column(row, 1)?);
                if let Some(text) = messages::search_text(&item) {
                    self.entry("message", &id, &item, text);
                }
            }
        }
        Ok(())
    }

    fn profile(&mut self, c: &Context, key: &str, source: &'static str) -> Result<()> {
        c.check_cancel()?;
        let record =
            c.db.prepare_cached(
                "SELECT body,revision FROM profile_records WHERE domain='chat' AND record_key=?",
            )?
            .query_row([key], |r| {
                Ok((records::json_column(r, 0)?, r.get::<_, i64>(1)?))
            })
            .optional()?;
        if let Some((value, revision)) = record {
            let value = unwrap_value(value);
            if key == CHAT_ARCHIVE && value["storageFormat"] == CHUNKED_ARCHIVE {
                if !super::credential(&value) {
                    self.chunked_archive(c, &value, revision)?;
                }
            } else {
                self.visit(&|| c.check_cancel(), source, "", &value, 0)?;
            }
        }
        Ok(())
    }

    fn chunked_archive(&mut self, c: &Context, value: &Value, revision: i64) -> Result<()> {
        // Follow only groups reachable from the committed manifest. Unreferenced
        // uploads are not archive entries. Release each group before reading the next.
        let mut lookup =
            c.db.prepare_cached("SELECT body FROM profile_archive_chunks WHERE hash=?")?;
        let check_cancel = || c.check_cancel();
        let Some(archived) = archive_manifest(&mut lookup, value, &check_cancel)? else {
            return Ok(());
        };
        let candidates =
            self.filters
                .archive_candidates(c, revision, &archived, &self.character)?;
        for (id, groups) in &archived {
            check_cancel()?;
            if !self.accepts(id) {
                continue;
            }
            // A private branch name is never stored in the index. Its entries
            // can override that name with a public character, so keep its scan.
            let indexed = candidates.as_ref().filter(|_| safe_character(id));
            if indexed.is_some_and(|ids| ids.is_empty()) {
                continue;
            }
            let mut group = (id.clone(), 0);
            for (index, chunks) in groups
                .as_array()
                .ok_or_else(|| invalid("Invalid archive groups"))?
                .iter()
                .enumerate()
            {
                check_cancel()?;
                group.1 = index;
                if indexed.is_some_and(|ids| !ids.contains(&group)) {
                    continue;
                }
                let messages = archive_messages(&mut lookup, chunks, &check_cancel)?;
                self.visit(&check_cancel, "archive", id, &messages, 0)?;
            }
        }
        Ok(())
    }
}

fn wrapped(text: &str) -> Option<Value> {
    let text = text.trim();
    text.starts_with(['{', '[', '"'])
        .then(|| serde_json::from_str(text).ok())
        .flatten()
}

pub(super) fn unwrap_value(item: Value) -> Value {
    item.as_str().and_then(wrapped).unwrap_or(item)
}

pub(super) fn archive_manifest(
    lookup: &mut rusqlite::CachedStatement<'_>,
    value: &Value,
    check_cancel: &impl Fn() -> Result<()>,
) -> Result<Option<serde_json::Map<String, Value>>> {
    let mut manifest = chunk_json(lookup, &value["manifest"], check_cancel)?;
    if super::credential(&manifest) {
        return Ok(None);
    }
    match manifest.get_mut("archived").map(Value::take) {
        Some(Value::Object(archived)) => Ok(Some(archived)),
        _ => Err(invalid("Invalid archive chunk manifest")),
    }
}

pub(super) fn archive_messages(
    lookup: &mut rusqlite::CachedStatement<'_>,
    chunks: &Value,
    check_cancel: &impl Fn() -> Result<()>,
) -> Result<Value> {
    let messages = chunk_json(lookup, chunks, check_cancel)?;
    if !messages.is_array() {
        return Err(invalid("Invalid archive messages"));
    }
    Ok(messages)
}

fn chunk_json(
    lookup: &mut rusqlite::CachedStatement<'_>,
    chunks: &Value,
    check_cancel: &impl Fn() -> Result<()>,
) -> Result<Value> {
    let mut text = String::new();
    for hash in chunks
        .as_array()
        .ok_or_else(|| invalid("Invalid archive chunks"))?
    {
        check_cancel()?;
        let hash = hash
            .as_str()
            .filter(|hash| media::valid_hash(hash))
            .ok_or_else(|| invalid("Invalid archive chunk digest"))?;
        let mut rows = lookup.query([hash])?;
        let row = rows
            .next()?
            .ok_or_else(|| conflict("ARCHIVE_CHUNK_MISSING", "Chat archive chunk is missing"))?;
        let data = text_column(row, 0)?;
        if canonical::digest(data.as_bytes()) != hash {
            return Err(invalid("Chat archive chunk digest mismatch"));
        }
        text.push_str(data);
    }
    Ok(serde_json::from_str(&text)?)
}

pub(in crate::storage) fn memories(c: &Context, command: &Value) -> Result<Value> {
    c.check_cancel()?;
    let raw = string(command, "search")?;
    if raw.trim().is_empty() || raw.chars().count() > 200 || raw.chars().any(char::is_control) {
        return Err(invalid(
            "Search must contain 1–200 characters without control characters",
        ));
    }
    let character = command
        .get("character")
        .filter(|v| !v.is_null())
        .map(|_| string(command, "character"))
        .transpose()?
        .unwrap_or("");
    if character.chars().count() > 160 {
        return Err(invalid("Character must be at most 160 characters"));
    }
    let limit = command
        .get("limit")
        .map(Value::as_u64)
        .unwrap_or(Some(10))
        .filter(|n| (1..=30).contains(n))
        .ok_or_else(|| invalid("Memory limit must be 1–30"))?;
    let archive = command
        .get("includeArchive")
        .map(Value::as_bool)
        .unwrap_or(Some(true))
        .ok_or_else(|| invalid("includeArchive must be a boolean"))?;
    let clean = PRIVATE_TEXT.replace_all(raw.trim(), " ");
    let query = clean.trim();
    let groups = expand_query(query, true);
    let terms = all_expanded_terms(&groups);
    let mut search = Search {
        character: character.trim().to_lowercase(),
        limit: limit as usize,
        now: now(),
        filters: chat_search::Filters::new(&groups),
        groups,
        total: 0,
        hits: Vec::new(),
    };
    if !search.groups.is_empty() {
        search.profile(c, "aics_chat_memories_v1", "memory")?;
        search.messages(c)?;
        if archive {
            search.profile(c, CHAT_ARCHIVE, "archive")?;
            search.profile(c, "aics_chat_story_summary_v1", "archive")?;
        }
    }
    Ok(json!({"query":query,"expandedTerms":terms,"total":search.total,"items":search.hits}))
}

impl Storage {
    /// Read a memory search on a cancellable, revision-consistent workspace reader.
    pub async fn search_chat_memories(&self, command: Value, principal: &str) -> Result<Value> {
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        validate_operation_id(&command)?;
        self.read(move |c| memories(c, &command)).await
    }
}
