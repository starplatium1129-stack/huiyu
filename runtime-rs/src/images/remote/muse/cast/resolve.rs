use super::super::*;
use super::clean::{is_cast_count_tag, is_wardrobe_token, public_tags};
use super::input::{
    CastGender, CastMember, OutfitChoice, catalog_outfit_parts, outfit_missing, outfit_owner,
};
use super::input::{MAX_ACTION_CHARS, MAX_OUTFIT_PROMPT_CHARS, validate_member_bbox};
use super::ref_layout::{ParsedReferenceLayout, reference_people};
use super::reference_outfit::reference_clothing_and_pose;
use super::text::{Prose::Cast, normalize_key, unique_tags};
use super::{CastMemberInput, ResolvedActor, SceneContext, studio};
use std::collections::HashSet;
use text::{nonempty, strings};

fn string_list(value: &Value) -> Vec<String> {
    strings(value).filter_map(nonempty).map(str::to_owned).collect()
}

fn name_fields(data: &Value) -> impl Iterator<Item = &str> {
    let popular = &data["popular"];
    [popular["originalName"].as_str(), popular["displayName"].as_str(), data["profile"]["name"].as_str()]
        .into_iter()
        .flatten()
}

pub(super) fn actors(
    catalog: &crate::catalog::Catalog,
    wardrobe_db: Option<&Connection>,
    input: &SceneSelection,
    raw_cast: &[CastMemberInput],
    reference: Option<&ParsedReferenceLayout>,
    family: &str,
) -> Result<Vec<ResolvedActor>> {
    let ref_people = reference_people(reference);
    let ref_char_count = ref_people.len();
    let inherit_ref_outfit = family == "moss-image" && ref_char_count >= raw_cast.len();
    let source_identity = input.reference_identity_terms.as_deref().unwrap_or_default();
    let raw_reference_tags = input.reference_tags.as_deref().unwrap_or_default();
    let count_tags: HashSet<String> = raw_reference_tags
        .iter()
        .filter(|tag| is_cast_count_tag(tag))
        .map(|tag| normalize_key(tag))
        .collect();
    let single_count = count_tags.iter().filter(|tag| tag.as_str() != "solo").count() <= 1
        && count_tags.iter().all(|tag| {
            tag == "solo"
                || matches!(tag.replace(' ', "").as_str(), "1girl" | "1boy" | "1person" | "1woman" | "1man")
        });
    let mut single_outfit = String::new();
    if raw_cast.len() > 1 && ref_char_count < 2 && reference.is_none_or(|layout| layout.canvas == "single") {
        if let Some(person) = ref_people.first() {
            single_outfit = reference_clothing_and_pose(person, source_identity).0;
        }
        if single_outfit.is_empty() && single_count && (ref_char_count == 1 || !count_tags.is_empty()) {
            single_outfit = unique_tags(
                raw_reference_tags.iter().filter(|tag| is_wardrobe_token(tag)).map(|tag| normalize_key(tag)),
            )
            .join(", ");
        }
    }

    let mut seen_keys = HashSet::new();
    let mut actors = Vec::with_capacity(raw_cast.len());
    for (index, supplied_member) in raw_cast.iter().map(|input| &input.member).enumerate() {
        let mut effective = supplied_member.clone();
        let (mapped_clothing, mapped_pose) = if raw_cast.len() > 1 && ref_char_count > 1 {
            ref_people
                .get(index)
                .map(|item| reference_clothing_and_pose(item, source_identity))
                .unwrap_or_default()
        } else if supplied_member
            .outfit_id
            .as_deref()
            .is_some_and(|id| id.trim().eq_ignore_ascii_case("custom"))
            || supplied_member.outfit_prompt.as_deref().is_some_and(|value| !value.trim().is_empty())
        {
            (single_outfit.clone(), String::new())
        } else {
            (String::new(), String::new())
        };
        if !mapped_clothing.is_empty() {
            let text = mapped_clothing.strip_prefix("wearing ").unwrap_or(&mapped_clothing);
            effective.outfit_prompt = Some(
                text.chars()
                    .take(MAX_OUTFIT_PROMPT_CHARS)
                    .collect::<String>()
                    .trim_end_matches([',', ' '])
                    .to_owned(),
            );
            effective.outfit_id = None;
            effective.outfit_explicit = Some(true);
        }
        let member = &effective;
        let raw_id = member.character_id.as_deref().unwrap_or("custom").trim();
        if raw_id.is_empty() || raw_id.chars().count() > 160 || raw_id.chars().any(char::is_control) {
            return Err(ApiError::invalid("cast 成员的 characterId 须为 1–160 个有效字符"));
        }
        if let Some(custom_outfit) = supplied_member.outfit_prompt.as_deref()
            && custom_outfit.chars().count() > MAX_OUTFIT_PROMPT_CHARS
        {
            return Err(ApiError::invalid(format!(
                "cast 成员的 outfitPrompt 不能超过 {MAX_OUTFIT_PROMPT_CHARS} 字"
            )));
        }
        if let Some(bbox) = member.bbox {
            validate_member_bbox(bbox, raw_id)?;
        }
        let mut action = member
            .action
            .as_deref()
            .map(|text| {
                Cast.clean(
                    &text
                        .replace(['\r', '\n'], " ")
                        .trim()
                        .chars()
                        .take(MAX_ACTION_CHARS)
                        .collect::<String>(),
                )
            })
            .unwrap_or_default();
        if family == "anima" && action.is_empty() {
            action = mapped_pose;
        }
        let actor = if member.is_custom() {
            resolve_custom_actor(member, index, action)?
        } else if let Some(character) = studio::cast_character(raw_id) {
            studio::resolve_studio_actor(character, member, action, wardrobe_db)?
        } else {
            resolve_popular_actor(catalog, raw_id, member, action, inherit_ref_outfit)?
        };
        if !seen_keys.insert(actor.key.clone()) {
            return Err(ApiError::invalid(format!("cast 中存在重复角色：{}", actor.name)));
        }
        actors.push(actor);
    }

    Ok(actors)
}

fn resolve_popular_actor(
    catalog: &crate::catalog::Catalog,
    raw_character: &str,
    member: &CastMember,
    action: String,
    inherit_reference_outfit: bool,
) -> Result<ResolvedActor> {
    let record = library::CharacterId::Cast(raw_character).record(catalog)?;
    let resolved_id = &record.id;
    let popular = &record.data["popular"];
    let display = library::display_name(&record.data).unwrap_or(resolved_id);
    let choice = OutfitChoice::for_member(member)?;
    let explicit = choice.explicit(member.outfit_explicit);
    let chosen = match choice {
        OutfitChoice::Catalog(id) => Some(library::qualified_outfit_id(resolved_id, id)),
        OutfitChoice::Default => catalog.default_outfit_id(resolved_id)?,
        _ => None,
    };
    let outfit_record = chosen
        .as_deref()
        .filter(|id| !id.is_empty())
        .map(|id| -> Result<_> {
            let outfit = catalog.get("outfit", id).map_err(|_| outfit_missing(resolved_id, id))?;
            if let Some(owner) = outfit.data["characterId"].as_str().filter(|id| !id.is_empty()) {
                outfit_owner(resolved_id, id, owner)?;
            }
            Ok(outfit)
        })
        .transpose()?;
    let outfit_data = outfit_record.as_ref().map(|rec| &rec.data["outfit"]);
    let identity_override = outfit_data.filter(|_| !inherit_reference_outfit || explicit);

    let raw_char_tokens = string_list(&popular["characterTokens"]);
    let exact_tokens = string_list(&popular["exactTokens"]);
    let character_tokens = if !raw_char_tokens.is_empty() {
        raw_char_tokens
    } else {
        exact_tokens.into_iter().take(1).collect()
    };
    let copyright_tokens = string_list(&popular["copyrightTokens"]);

    let override_identity =
        identity_override.map(|o| string_list(&o["identityTokensOverride"])).unwrap_or_default();
    let base_identity_raw = string_list(&popular["identityTokens"]);
    let identity_source = if !override_identity.is_empty() { &override_identity } else { &base_identity_raw };
    let identity_tokens: Vec<String> =
        public_tags(identity_source).into_iter().filter(|token| !is_wardrobe_token(token)).collect();

    let raw_prose = library::identity_prose(&record.data, Cast).unwrap_or_else(|| {
        if identity_tokens.is_empty() {
            display.to_owned()
        } else {
            format!("{display}, {}", Cast.humanize_tokens(identity_tokens.iter().map(String::as_str)))
        }
    });
    let name = raw_prose
        .split(" from ")
        .next()
        .unwrap_or("")
        .split(',')
        .next()
        .and_then(nonempty)
        .unwrap_or(display)
        .to_owned();
    let identity_caption =
        match identity_override.and_then(|o| o["identityProseOverride"].as_str()).and_then(nonempty) {
            Some(variant) => Cast.clean(&format!("{name}, {variant}")),
            None => Cast.clean(&raw_prose),
        };

    let gender = if base_identity_raw.iter().any(|token| {
        matches!(normalize_key(token).as_str(), "1boy" | "1 boy" | "male" | "man" | "male focus")
    }) {
        "boy"
    } else if base_identity_raw
        .iter()
        .any(|token| matches!(normalize_key(token).as_str(), "1girl" | "1 girl" | "female" | "woman"))
        || !raw_prose.to_ascii_lowercase().contains("non-binary")
    {
        "girl"
    } else {
        "other"
    };

    let (outfit_tokens, outfit_caption) = choice.override_parts().unwrap_or_else(|| {
        let Some(outfit) = outfit_data else { return Default::default() };
        catalog_outfit_parts(outfit["prose"].as_str(), public_tags(&string_list(&outfit["tokens"])))
    });

    let mut aliases: Vec<_> = name_fields(&record.data).filter_map(nonempty).map(str::to_owned).collect();
    aliases.extend(string_list(&popular["aliases"]));
    aliases.extend(character_tokens.iter().cloned());
    aliases.extend(copyright_tokens.iter().cloned());

    Ok(ResolvedActor {
        key: format!("popular:{resolved_id}"),
        name,
        character_tokens,
        copyright_tokens,
        aliases,
        identity_tokens,
        outfit_tokens,
        identity_caption,
        outfit_caption,
        outfit_explicit: explicit,
        action,
        bbox: member.bbox,
        gender,
    })
}

pub(super) fn resolve_scene_context(
    catalog: &crate::catalog::Catalog,
    kind: Option<&str>,
    id: &str,
) -> Result<SceneContext> {
    if id.is_empty() || id.len() > 180 {
        return Err(ApiError::invalid("目录场景或蓝图 ID 无效"));
    }
    let record = library::scene_record(catalog, kind, id)?;
    let data = &record.data;
    let prose_parts: Vec<_> =
        [library::scene_caption(data, ["animaCaption", "promptProse"]), library::adult_scene_prose(data)]
            .into_iter()
            .flatten()
            .collect();
    let camera = data["camera"].as_str().unwrap_or("").trim().to_owned();

    let mut raw_tags = Vec::new();
    if let Some(prompt) = data["prompt"].as_str() {
        raw_tags.push(prompt.to_owned());
    }
    raw_tags.extend(string_list(&data["tags"]));
    if !camera.is_empty() && camera.is_ascii() {
        raw_tags.push(camera.clone());
    }

    let mut source_identity_terms = Vec::new();
    if record.kind == "blueprint"
        && let Some(owner_id) = data["characterId"].as_str().filter(|s| !s.is_empty())
        && let Ok(owner) = library::CharacterId::Exact(owner_id).record(catalog)
    {
        let pop = &owner.data["popular"];
        source_identity_terms.extend(name_fields(&owner.data).map(str::to_owned));
        source_identity_terms.extend(string_list(&pop["aliases"]));
        source_identity_terms.extend(string_list(&pop["characterTokens"]));
        source_identity_terms.extend(string_list(&pop["copyrightTokens"]));
    } else if record.kind == "scene" {
        source_identity_terms.extend(super::studio::scene_identity_terms());
    }

    Ok(SceneContext {
        recommended_size: library::recommended_size(data),
        prose: prose_parts.join(" "),
        tags: public_tags(&raw_tags),
        camera,
        source_identity_terms,
    })
}

fn resolve_custom_actor(member: &CastMember, index: usize, action: String) -> Result<ResolvedActor> {
    let name = member.name.as_deref().unwrap_or_default().trim();
    let appearance = member.appearance.as_deref().unwrap_or_default().trim();
    if name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(ApiError::invalid("原创角色的 name 须为不超过 80 字的单行文字"));
    }
    if appearance.chars().count() > 400 {
        return Err(ApiError::invalid("原创角色的 appearance 不能超过 400 字"));
    }
    if name.is_empty() && appearance.is_empty() {
        return Err(ApiError::invalid("原创角色至少需要填写 name 或 appearance"));
    }

    let (gender, subject) = match member.gender.unwrap_or_default() {
        CastGender::Girl => ("girl", "a girl"),
        CastGender::Boy => ("boy", "a boy"),
        CastGender::Other => ("other", "a person"),
    };
    let identity_tokens = public_tags(&[if appearance.is_empty() { name } else { appearance }]);
    let identity_caption = [name, subject, appearance]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    let identity_caption = Cast.ensure_sentence(&Cast.clean(&identity_caption));

    let choice = OutfitChoice::for_member(member)?;
    let (outfit_tokens, outfit_caption) = choice.override_parts().unwrap_or_default();
    let aliases = (!name.is_empty()).then(|| name.to_owned()).into_iter().collect();
    let name = if name.is_empty() { format!("Original character {}", index + 1) } else { name.to_owned() };

    Ok(ResolvedActor {
        key: format!("custom:{index}"),
        name,
        character_tokens: Vec::new(),
        copyright_tokens: Vec::new(),
        aliases,
        identity_tokens,
        outfit_tokens,
        identity_caption,
        outfit_caption,
        outfit_explicit: choice.explicit(member.outfit_explicit),
        action,
        bbox: member.bbox,
        gender,
    })
}
