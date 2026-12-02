use super::super::*;
use super::clean::public_tags;
use super::text::{Prose::Cast, format_custom_outfit_caption, nonempty};

pub(super) const MAX_CAST_MEMBERS: usize = 5;
pub(super) const MAX_ACTION_CHARS: usize = 600;
pub(super) const MAX_OUTFIT_PROMPT_CHARS: usize = 400;
pub(super) const MAX_INTERACTION_CHARS: usize = 1000;

#[derive(Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum CastGender {
    #[default]
    Girl,
    Boy,
    Other,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(transparent)]
pub(in super::super) struct CastMemberInput {
    #[serde(deserialize_with = "deserialize_member")]
    pub(super) member: CastMember,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CastMember {
    #[serde(skip_serializing_if = "Option::is_none", alias = "character")]
    pub(super) character_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) appearance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) gender: Option<CastGender>,
    #[serde(skip_serializing_if = "Option::is_none", alias = "outfit")]
    pub(super) outfit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", alias = "customOutfit", alias = "outfitText")]
    pub(super) outfit_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) outfit_explicit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) bbox: Option<[f64; 4]>,
}

fn deserialize_member<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<CastMember, D::Error> {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum CastMemberRepr {
        Shorthand(String),
        Object(CastMember),
    }
    use serde::Deserialize;
    match CastMemberRepr::deserialize(deserializer)? {
        CastMemberRepr::Object(member) => Ok(member),
        CastMemberRepr::Shorthand(raw) => parse_shorthand(&raw).map_err(serde::de::Error::custom),
    }
}

fn parse_shorthand(raw: &str) -> std::result::Result<CastMember, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("cast 成员不能为空字符串");
    }
    let Some((char_part, rest)) = trimmed.split_once(':') else {
        return Ok(CastMember { character_id: Some(trimmed.to_owned()), ..Default::default() });
    };
    let character_id = char_part.trim();
    if character_id.is_empty() {
        return Err("cast 简写缺少角色 ID，格式为 角色ID[:服装ID|=自定义服装|none][:动作]");
    }
    let (outfit_part, action_part) = match rest.split_once(':') {
        Some((o, a)) => (o.trim(), a.trim()),
        None => (rest.trim(), ""),
    };
    let (outfit_id, outfit_prompt, outfit_explicit) = if let Some(custom) = outfit_part.strip_prefix('=') {
        let custom = custom.trim();
        if custom.is_empty() {
            return Err("cast 简写中 = 后面需要填写自定义服装描述");
        }
        (None, Some(custom.to_owned()), Some(true))
    } else if !outfit_part.is_empty() {
        (Some(outfit_part.to_owned()), None, Some(true))
    } else {
        (None, None, None)
    };
    let action = (!action_part.is_empty()).then(|| action_part.to_owned());
    Ok(CastMember {
        character_id: Some(character_id.to_owned()),
        outfit_id,
        outfit_prompt,
        outfit_explicit,
        action,
        ..Default::default()
    })
}

impl CastMember {
    pub(super) fn is_custom(&self) -> bool {
        self.character_id.as_deref().is_none_or(|id| {
            ["custom", "original", "oc"].iter().any(|value| id.trim().eq_ignore_ascii_case(value))
        })
    }
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(untagged, expecting = "data did not match any variant of untagged enum Raw")]
pub(in super::super) enum InteractionInput {
    Single(String),
    List(Vec<String>),
}

impl InteractionInput {
    pub(super) fn normalize(&self) -> Result<String> {
        let joined = match self {
            Self::Single(s) => s.trim().to_owned(),
            Self::List(list) => list
                .iter()
                .map(|item| item.trim())
                .filter(|item| !item.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        };
        let normalized = joined.replace(['\r', '\n'], " ");
        let trimmed = normalized.trim();
        if trimmed.chars().count() > MAX_INTERACTION_CHARS {
            return Err(ApiError::invalid(format!(
                "interaction 互动描述不能超过 {MAX_INTERACTION_CHARS} 字"
            )));
        }
        Ok(trimmed.to_owned())
    }
}

fn is_clear_outfit_sentinel(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "none" | "custom" | "clear" | "off" | "naked" | "nude"
    )
}

pub(super) enum OutfitChoice<'a> {
    Default,
    Catalog(&'a str),
    Custom(&'a str),
    Nude,
    Clear,
}

impl<'a> OutfitChoice<'a> {
    pub(super) fn for_member(member: &'a CastMember) -> Result<Self> {
        let id = member.outfit_id.as_deref().and_then(nonempty);
        let prompt = member.outfit_prompt.as_deref().and_then(nonempty);
        if let Some(id) = id.filter(|id| !is_clear_outfit_sentinel(id)) {
            if member.is_custom() {
                return Err(ApiError::invalid(
                    "原创角色请用 outfitPrompt 描述服装，outfitId 可省略或用于清空默认服",
                ));
            }
            if prompt.is_some() {
                return Err(ApiError::invalid(
                    "同一角色请只传 outfitId 或 outfitPrompt 中的一项（自定义服装时省略 outfitId 或设为 none）",
                ));
            }
            return Ok(Self::Catalog(id));
        }
        Ok(match (prompt, id) {
            (Some(text), _) => Self::Custom(text),
            (_, Some(id)) if id.eq_ignore_ascii_case("nude") || id.eq_ignore_ascii_case("naked") => {
                Self::Nude
            }
            (_, Some(_)) => Self::Clear,
            _ => Self::Default,
        })
    }

    pub(super) fn explicit(&self, flag: Option<bool>) -> bool {
        match self {
            Self::Default => flag.unwrap_or(false),
            Self::Catalog(_) => flag.unwrap_or(true),
            _ => true,
        }
    }

    pub(super) fn override_parts(&self) -> Option<(Vec<String>, String)> {
        match self {
            Self::Custom(text) => {
                let cleaned = Cast.clean(text);
                Some((public_tags(&[&cleaned]), format_custom_outfit_caption(&cleaned)))
            }
            Self::Nude => Some((vec!["nude".into()], "Nude.".into())),
            Self::Clear => Some(Default::default()),
            _ => None,
        }
    }
}

pub(super) fn catalog_outfit_parts(prose: Option<&str>, tags: Vec<String>) -> (Vec<String>, String) {
    let caption = Cast.outfit_caption(prose, tags.iter().map(String::as_str));
    (tags, caption)
}

pub(super) fn outfit_missing(character: &str, id: &str) -> ApiError {
    ApiError::new(404, "CAST_OUTFIT_NOT_FOUND", format!("未找到角色 {character} 的服装 {id}"))
}

pub(super) fn outfit_owner(character: &str, id: &str, owner: &str) -> Result<()> {
    if character != owner {
        return Err(ApiError::new(
            422,
            "CAST_OUTFIT_MISMATCH",
            format!("服装 {id} 属于角色 {owner}，不能穿在 {character} 身上"),
        ));
    }
    Ok(())
}

pub(super) fn validate_member_bbox(bbox: [f64; 4], name: &str) -> Result<()> {
    if !layout::valid_relative_box(bbox, 1.0) {
        return Err(ApiError::invalid(format!(
            "角色 {name} 的 bbox 须为 0..1 归一化坐标 [y1, x1, y2, x2]，且 y1 < y2、x1 < x2"
        )));
    }
    Ok(())
}
