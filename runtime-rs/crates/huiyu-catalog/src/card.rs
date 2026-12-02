//! Character-card document format shared by catalog authoring and chat imports.
use huiyu_core::error::{ApiError, Result};
use serde::Deserialize;
use serde_json::Value;

pub const MAX_JSON: usize = 1024 * 1024;

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct CardData {
    pub name: String,
    pub system_prompt: String,
    pub description: String,
    pub first_mes: String,
    alternate_greetings: Vec<String>,
    pub personality: String,
    pub scenario: String,
    pub mes_example: String,
    pub post_history_instructions: String,
    pub extensions: CardExtensions,
    pub character_book: Option<Lorebook>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct CardExtensions {
    pub depth_prompt: Option<DepthPrompt>,
    huiyu: Value,
}

#[derive(Deserialize)]
pub struct DepthPrompt {
    pub prompt: String,
    #[serde(default = "default_depth")]
    pub depth: usize,
}

fn default_depth() -> usize {
    1
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Lorebook {
    pub scan_depth: Option<usize>,
    pub token_budget: Option<usize>,
    pub recursive_scanning: Option<bool>,
    pub entries: Vec<LoreEntry>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct LoreEntry {
    #[serde(alias = "name")]
    pub comment: String,
    #[serde(alias = "key")]
    pub keys: Vec<String>,
    #[serde(alias = "keysecondary")]
    pub secondary_keys: Vec<String>,
    pub enabled: Option<bool>,
    pub disable: Option<bool>,
    pub constant: bool,
    pub selective: bool,
    pub case_sensitive: bool,
    pub use_regex: bool,
    pub whole_words: bool,
    #[serde(alias = "order")]
    pub insertion_order: i64,
    pub position: Value,
    pub depth: Option<usize>,
    pub content: String,
}

impl Lorebook {
    fn len(&self) -> usize {
        self.entries.len()
    }
}

impl CardData {
    pub fn lore_count(&self) -> usize {
        self.character_book.as_ref().map_or(0, |book| book.len())
    }

    pub fn catalog_id(&self) -> Option<&str> {
        self.extensions.huiyu["character_id"].as_str().filter(|id| {
            !id.is_empty()
                && id.len() <= 80
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        })
    }

    pub fn voice_id(&self) -> Option<&str> {
        self.extensions.huiyu["voice_id"]
            .as_str()
            .map(str::trim)
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 64
                    && id.bytes().enumerate().all(|(idx, b)| {
                        b.is_ascii_lowercase()
                            || b.is_ascii_digit()
                            || (idx > 0 && matches!(b, b'_' | b'-'))
                    })
            })
    }

    pub fn greeting(&self) -> &str {
        if self.first_mes.trim().is_empty() {
            self.alternate_greetings
                .iter()
                .find(|s| !s.trim().is_empty())
                .map_or("", String::as_str)
        } else {
            &self.first_mes
        }
    }

    pub fn greetings(&self) -> Vec<&str> {
        let mut out = Vec::new();
        for candidate in std::iter::once(self.first_mes.as_str())
            .chain(self.alternate_greetings.iter().map(String::as_str))
        {
            if candidate.trim().is_empty() || utf16_len(candidate) > 16000 {
                continue;
            }
            if !out.contains(&candidate) {
                out.push(candidate);
            }
        }
        out
    }

    pub fn validate_import(&self) -> Result<()> {
        if self.name.trim().is_empty()
            || utf16_len(&self.name) > 80
            || self.name.chars().any(char::is_control)
        {
            return Err(ApiError::invalid("角色名不能为空、含控制符或超过 80 字"));
        }
        if utf16_len(self.greeting()) > 16000
            || self
                .alternate_greetings
                .iter()
                .any(|item| !item.trim().is_empty() && utf16_len(item) > 16000)
        {
            return Err(ApiError::invalid("开场白超过 16000 字"));
        }
        Ok(())
    }
}

pub fn is_id(id: &str) -> bool {
    id.strip_prefix("card-").is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

pub fn parse_document(bytes: &[u8]) -> Result<(Value, CardData)> {
    if bytes.len() > MAX_JSON {
        return Err(ApiError::invalid("角色卡 JSON 超过 1 MiB"));
    }
    let source: Value =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .map_err(|_| ApiError::invalid("角色卡不是有效的 UTF-8 JSON"))?;
    let data = match source.get("spec") {
        Some(spec) if spec == "chara_card_v2" || spec == "chara_card_v3" => &source["data"],
        None if source.get("name").is_some()
            && [
                "description",
                "first_mes",
                "personality",
                "scenario",
                "mes_example",
            ]
            .iter()
            .any(|key| source.get(key).is_some()) =>
        {
            &source
        }
        _ => return Err(ApiError::invalid("请选择酒馆 V1、V2 或 V3 角色卡")),
    };
    let card =
        CardData::deserialize(data).map_err(|_| ApiError::invalid("角色卡的字段格式错误"))?;
    card.validate_import()?;
    Ok((source, card))
}

pub(crate) fn validate_catalog_card(entry: &Value, character_id: &str) -> Result<()> {
    if !entry["id"].as_str().is_some_and(is_id) {
        return Err(ApiError::invalid("聊天卡需要稳定的卡片 ID"));
    }
    let document = &entry["document"];
    let (_, card) = parse_document(&serde_json::to_vec(document)?)?;
    if card.catalog_id() != Some(character_id)
        || [
            "name",
            "description",
            "personality",
            "scenario",
            "first_mes",
            "mes_example",
        ]
        .iter()
        .any(|field| {
            document["data"][field]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
        })
    {
        return Err(ApiError::invalid(
            "项目聊天卡须关联当前角色并填写人设、场景、开场白和示例对话",
        ));
    }
    Ok(())
}
