mod clean;
mod compile;
mod input;
mod layout_bind;
mod ref_layout;
mod reference_outfit;
mod resolve;
mod scene_reference;
pub(super) mod studio;
pub(super) mod text;

use super::*;
pub(crate) use clean::fusion_scene_is_wardrobe_free;
use clean::{CastFormation, clean_moss_reference_prose, count_tags_by_gender, is_wardrobe_token};
use compile::{CompileContext, compile_family_prompt};
use input::MAX_CAST_MEMBERS;
pub(super) use input::{CastMemberInput, InteractionInput};
use ref_layout::parse_reference_layout;
use resolve::resolve_scene_context;
use std::collections::HashSet;
use text::{Prose::Cast, normalize_key, unique_tags};

fn fusion_cast_members(members: &[CastMemberInput]) -> Vec<crate::interrogate::fuse::FuseCastMember> {
    members
        .iter()
        .map(|input| crate::interrogate::fuse::FuseCastMember {
            action: input.member.action.clone().unwrap_or_default(),
            ..Default::default()
        })
        .collect()
}

pub(super) struct ResolvedActor {
    pub(super) key: String,
    pub(super) name: String,
    pub(super) character_tokens: Vec<String>,
    pub(super) copyright_tokens: Vec<String>,
    pub(super) aliases: Vec<String>,
    pub(super) identity_tokens: Vec<String>,
    pub(super) outfit_tokens: Vec<String>,
    pub(super) identity_caption: String,
    pub(super) outfit_caption: String,
    pub(super) outfit_explicit: bool,
    pub(super) action: String,
    pub(super) bbox: Option<[f64; 4]>,
    pub(super) gender: &'static str,
}

#[derive(Default)]
pub(super) struct SceneContext {
    pub(super) recommended_size: Option<(u64, u64)>,
    pub(super) prose: String,
    pub(super) tags: Vec<String>,
    pub(super) camera: String,
    pub(super) source_identity_terms: Vec<String>,
}

pub(super) fn prepare(
    config: &crate::config::Config,
    input: SceneSelection,
    fallback: Option<&str>,
) -> Result<PreparedScene> {
    let model = input.model_id.as_deref().or(fallback).unwrap_or(ANIMA);
    if model == "manga-screen" || input.kind.as_deref() == Some("manga") || input.has_manga_fields() {
        return Err(ApiError::invalid("多角色同框（cast）不支持 manga-screen 漫画处理模式"));
    }
    if input.has_character_lora() || input.outfit_id.is_some() {
        return Err(ApiError::invalid(
            "使用 cast 多角色同框时请勿同时传单角色 character、loraId、loraStrength 或顶层 outfitId（服装请在每个 cast 成员内指定）",
        ));
    }

    let raw_cast = input.cast.as_ref().filter(|list| !list.is_empty()).ok_or_else(|| {
        ApiError::invalid("cast 须包含 1–5 名角色；排布、互动和反推参考字段须搭配 cast 使用")
    })?;
    if raw_cast.len() > MAX_CAST_MEMBERS {
        return Err(ApiError::invalid("同框阵容最多支持 5 名角色"));
    }
    let interaction_clean = match input.interaction.as_ref() {
        Some(raw) => Cast.clean(&raw.normalize()?),
        None => String::new(),
    };
    let formation = match input.formation.as_deref() {
        Some(raw) => CastFormation::parse(Some(raw))?,
        None if !interaction_clean.is_empty() && (2..=3).contains(&raw_cast.len()) => CastFormation::Close,
        None => CastFormation::Row,
    };

    let (spec, family) = submission::resolve_image_model(model)?;
    input.check_layout_family(family)?;
    if raw_cast.iter().any(|input| input.member.bbox.is_some()) && family != "moss-image" {
        return Err(ApiError::invalid("cast 成员的自定义 bbox 仅适用于 MOSS 图像模型"));
    }

    let (max_seed, variants) = submission::limits(&input, model, family)?;
    let catalog = library::open_catalog(config)?;
    let wardrobe_db = library::open_bundled_library(config).ok();

    let scene_ctx = input
        .id
        .as_deref()
        .map(|id| resolve_scene_context(&catalog, input.kind.as_deref(), id))
        .transpose()?;
    let (width, height) = input.prompt_size(family, || {
        submission::closest_size(spec, scene_ctx.as_ref().and_then(|ctx| ctx.recommended_size))
    })?;
    let parsed_ref_layout = input
        .layout
        .as_ref()
        .or(input.reference_layout.as_ref())
        .map(|layout| parse_reference_layout(layout, width, height))
        .transpose()?;
    let actors = resolve::actors(
        &catalog,
        wardrobe_db.as_ref(),
        &input,
        raw_cast,
        parsed_ref_layout.as_ref(),
        family,
    )?;

    let mut identity_terms: Vec<String> =
        actors.iter().flat_map(|actor| actor.aliases.iter().cloned()).collect();
    if let Some(ctx) = &scene_ctx {
        identity_terms.extend(ctx.source_identity_terms.iter().cloned());
    }
    identity_terms.extend(input.reference_identity_terms.iter().flatten().cloned());
    let local_keys: HashSet<String> = identity_terms
        .iter()
        .chain(actors.iter().flat_map(|a| a.identity_tokens.iter()))
        .chain(actors.iter().flat_map(|a| a.outfit_tokens.iter()))
        .map(|t| normalize_key(t))
        .collect();

    let reference_scene_tags =
        scene_reference::tags(input.reference_tags.as_deref().unwrap_or_default(), &local_keys);
    let scene_tags = scene_ctx
        .iter()
        .flat_map(|scene| &scene.tags)
        .filter(|token| !local_keys.contains(&normalize_key(token)) && !is_wardrobe_token(token));
    let shared_scene_tags = unique_tags(scene_tags.chain(&reference_scene_tags).cloned());

    let user_prompt_clean = Cast.clean(input.prompt.as_deref().unwrap_or(""));
    let clean_reference = |text: &str, scene_only: bool| {
        if scene_only {
            scene_reference::caption(text, &identity_terms)
        } else {
            Cast.clean(&clean_moss_reference_prose(text, &identity_terms, true))
        }
    };
    let scene_prose_clean =
        scene_ctx.as_ref().map(|scene| clean_reference(&scene.prose, false)).unwrap_or_default();
    let reference = parsed_ref_layout.as_ref();
    let structured_scene = reference.and_then(|layout| layout.scene.as_deref());
    let layout_caption = structured_scene
        .or_else(|| reference.and_then(|layout| layout.summary_caption.as_deref()))
        .map(|text| clean_reference(text, actors.len() > 1));
    let user_caption = input
        .reference_caption
        .as_deref()
        .filter(|_| structured_scene.is_none())
        .map(|text| clean_reference(text, actors.len() > 1 || family != "moss-image"));
    let ref_caption_clean = unique_tags(user_caption.into_iter().chain(layout_caption)).join(" ");

    let count_tags = count_tags_by_gender(actors.iter().map(|actor| actor.gender));

    let (resolved_prompt, default_negative) = compile_family_prompt(&CompileContext {
        family,
        width,
        height,
        formation,
        actors: &actors,
        scene_ctx: scene_ctx.as_ref(),
        parsed_ref_layout: parsed_ref_layout.as_ref(),
        identity_terms: &identity_terms,
        shared_scene_tags: &shared_scene_tags,
        reference_scene_tags: &reference_scene_tags,
        count_tags: &count_tags,
        user_prompt_clean: &user_prompt_clean,
        interaction_clean: &interaction_clean,
        scene_prose_clean: &scene_prose_clean,
        ref_caption_clean: &ref_caption_clean,
        user_negative: input.negative.as_deref(),
    })?;

    let mut payload = submission::prompt_payload(model, resolved_prompt, width, height);
    if family == "krea2" {
        for key in ["steps", "cfg"] {
            if let Some(value) = spec.get(key).filter(|v| !v.is_null()) {
                payload[key] = value.clone();
            }
        }
    }
    input.apply_options(&mut payload, family)?;
    input.apply_sampling(&mut payload, default_negative.as_deref().filter(|text| !text.trim().is_empty()));
    submission::prepare_payload(&mut payload, family)?;

    let cast_fusion = if family == "moss-image" && actors.len() > 1 {
        payload["prompt"].as_str().map(|draft| crate::interrogate::fuse::FuseCastInput {
            draft_prompt: draft.to_owned(),
            cast: fusion_cast_members(raw_cast),
            interaction: Some(interaction_clean).filter(|text| !text.is_empty()),
            user_description: Some(user_prompt_clean).filter(|text| !text.is_empty()),
            reference_scene: Some(ref_caption_clean).filter(|text| !text.is_empty()),
        })
    } else {
        None
    };
    Ok(PreparedScene {
        cast_fusion,
        kind: "cast".into(),
        id: input.id.unwrap_or_else(|| "cast".into()),
        family,
        model_id: model.to_owned(),
        payload,
        seed: input.seed,
        max_seed,
        variants,
    })
}
