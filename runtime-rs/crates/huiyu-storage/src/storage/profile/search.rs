use super::*;
use huiyu_core::search_semantics::{
    TermGroup, all_expanded_terms, expand_query, extract_snippet, normalize_query, score_text,
};
use regex::Regex;
use std::sync::LazyLock;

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

fn safe_character(id: &str) -> bool {
    // User-created cards have a public SHA-256 ID, not a credential.
    let card = id
        .strip_prefix("card-")
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    id.chars().count() <= 160
        && !id.chars().any(char::is_control)
        && !id.contains(['/', '\\'])
        && (card || !PRIVATE_TEXT.is_match(id))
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
    character: String,
    limit: usize,
    now: i64,
    total: usize,
    hits: Vec<Hit>,
}

impl Search {
    fn accepts(&self, character: &str) -> bool {
        self.character.is_empty()
            || character.eq_ignore_ascii_case(&self.character)
            || (!character.is_ascii() && character.to_lowercase() == self.character)
    }

    fn entry(&mut self, source: &'static str, character: &str, item: &Value, text: &str) {
        if !self.accepts(character) {
            return;
        }
        let lower = normalize_query(text);
        let Some(mut score) = score_text(&lower, None, &self.groups) else {
            return;
        };
        if !safe_character(character)
            || super::credential(item)
            || wrapped(text).is_some_and(|v| super::credential(&v))
        {
            return;
        }
        let clean = PRIVATE_TEXT.replace_all(text, " ");
        if let std::borrow::Cow::Owned(clean) = &clean {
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

    // Read only documented text fields. Never search serialized envelopes,
    // message attachments, revision maps, IDs, or other arbitrary metadata.
    fn visit(
        &mut self,
        c: &Context,
        source: &'static str,
        character: &str,
        value: &Value,
        depth: usize,
    ) -> Result<()> {
        c.check_cancel()?;
        if depth > 16 {
            return Ok(());
        }
        match value {
            Value::String(text) => {
                if let Some(nested) = wrapped(text) {
                    self.visit(c, source, character, &nested, depth + 1)?;
                } else {
                    self.entry(source, character, value, text);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.visit(c, source, character, item, depth + 1)?;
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
                                    self.visit(c, source, id, entries, depth + 1)?;
                                }
                            }
                        } else {
                            self.visit(c, source, character, child, depth + 1)?;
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
                            self.visit(c, source, id, entries, depth + 1)?;
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn messages(&mut self, c: &Context) -> Result<()> {
        // This schema has no indexed timestamp. Walk the newest inserted rows
        // backwards, with a hard scan bound even for an absent character.
        let mut stmt = c.db.prepare_cached(
            "SELECT id,body FROM chat_message_records ORDER BY rowid DESC LIMIT 10000",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let Ok(path) = serde_json::from_str::<Vec<String>>(text_column(row, 0)?) else {
                continue;
            };
            let id = match path.as_slice() {
                [kind, id, _] if kind == "history" => id,
                [kind, id, _, _] if kind == "branch" => id,
                _ => continue,
            };
            if self.accepts(id) {
                let item = records::json_column(row, 1)?;
                let item = item.as_str().and_then(wrapped).unwrap_or(item);
                if let Some(text) = item["content"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| item["text"].as_str())
                {
                    self.entry("message", id, &item, text);
                }
            }
        }
        Ok(())
    }

    fn profile(&mut self, c: &Context, key: &str, source: &'static str) -> Result<()> {
        c.check_cancel()?;
        let value =
            c.db.prepare_cached(
                "SELECT body FROM profile_records WHERE domain='chat' AND record_key=?",
            )?
            .query_row([key], |r| records::json_column(r, 0))
            .optional()?;
        if let Some(value) = value {
            let value = value.as_str().and_then(wrapped).unwrap_or(value);
            if key == CHAT_ARCHIVE && value["storageFormat"] == "huiyu-chat-archive-chunks-v1" {
                if !super::credential(&value) {
                    self.chunked_archive(c, &value)?;
                }
            } else {
                self.visit(c, source, "", &value, 0)?;
            }
        }
        Ok(())
    }

    fn chunked_archive(&mut self, c: &Context, value: &Value) -> Result<()> {
        // Follow only groups reachable from the committed manifest. Unreferenced
        // uploads are not archive entries. Release each group before reading the next.
        let mut lookup =
            c.db.prepare_cached("SELECT body FROM profile_archive_chunks WHERE hash=?")?;
        let manifest = chunk_json(c, &mut lookup, &value["manifest"])?;
        if super::credential(&manifest) {
            return Ok(());
        }
        let archived = manifest["archived"]
            .as_object()
            .ok_or_else(|| invalid("Invalid archive chunk manifest"))?;
        for (id, groups) in archived {
            c.check_cancel()?;
            if self.accepts(id) {
                for chunks in groups
                    .as_array()
                    .ok_or_else(|| invalid("Invalid archive groups"))?
                {
                    let messages = chunk_json(c, &mut lookup, chunks)?;
                    if !messages.is_array() {
                        return Err(invalid("Invalid archive messages"));
                    }
                    self.visit(c, "archive", id, &messages, 0)?;
                }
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

fn chunk_json(
    c: &Context,
    lookup: &mut rusqlite::CachedStatement<'_>,
    chunks: &Value,
) -> Result<Value> {
    let mut text = String::new();
    for hash in chunks
        .as_array()
        .ok_or_else(|| invalid("Invalid archive chunks"))?
    {
        c.check_cancel()?;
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
        groups,
        character: character.trim().to_lowercase(),
        limit: limit as usize,
        now: now(),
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
