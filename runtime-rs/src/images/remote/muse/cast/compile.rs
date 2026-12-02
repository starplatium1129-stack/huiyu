use super::super::*;
use super::clean::{CastFormation, clean_cast_negative, public_tags};
use super::layout_bind::build_moss_cast_layout;
use super::ref_layout::ParsedReferenceLayout;
use super::text::{Prose::Cast, conflicts_with_fair_skin, normalize_key, unique_tags};
use super::{ResolvedActor, SceneContext};
use std::collections::HashSet;

const ANIMA_DEFAULT_QUALITY: &[&str] =
    &["masterpiece", "best quality", "very aesthetic", "newest", "absurdres", "highres"];
const MOSS_DEFAULT_NEGATIVE: &str = "extra toes, lowres, (bad), text, error, fewer, extra, missing, worst quality, jpeg artifacts, low quality, watermark, unfinished, displeasing, oldest, early, signature, artistic error, username, bad feet, scan, [abstract], english text, shiny hair";

pub(super) struct CompileContext<'a> {
    pub(super) family: &'a str,
    pub(super) width: u64,
    pub(super) height: u64,
    pub(super) formation: CastFormation,
    pub(super) actors: &'a [ResolvedActor],
    pub(super) scene_ctx: Option<&'a SceneContext>,
    pub(super) parsed_ref_layout: Option<&'a ParsedReferenceLayout>,
    pub(super) identity_terms: &'a [String],
    pub(super) shared_scene_tags: &'a [String],
    pub(super) reference_scene_tags: &'a [String],
    pub(super) count_tags: &'a [String],
    pub(super) user_prompt_clean: &'a str,
    pub(super) interaction_clean: &'a str,
    pub(super) scene_prose_clean: &'a str,
    pub(super) ref_caption_clean: &'a str,
    pub(super) user_negative: Option<&'a str>,
}

pub(super) fn compile_family_prompt(ctx: &CompileContext<'_>) -> Result<(String, Option<String>)> {
    match ctx.family {
        "moss-image" => compile_moss(ctx),
        "anima" => Ok(compile_anima(ctx)),
        _ => Ok(compile_natural(ctx)),
    }
}

fn compile_moss(ctx: &CompileContext<'_>) -> Result<(String, Option<String>)> {
    let mut common_parts = vec![
        Cast.ensure_sentence(ctx.interaction_clean),
        ctx.user_prompt_clean.to_owned(),
        ctx.scene_prose_clean.to_owned(),
    ];
    if ctx.ref_caption_clean != ctx.user_prompt_clean {
        common_parts.push(ctx.ref_caption_clean.to_owned());
    }
    let mut summary_tags = ctx.count_tags.to_vec();
    summary_tags.extend(ctx.shared_scene_tags.iter().map(|t| t.replace('_', " ")));
    if !summary_tags.is_empty() {
        common_parts.push(unique_tags(summary_tags).join(", "));
    }

    let prompt_json = build_moss_cast_layout(
        ctx.actors,
        ctx.width,
        ctx.height,
        ctx.formation,
        ctx.parsed_ref_layout,
        ctx.identity_terms,
        common_parts,
    )?;
    let negative = cast_negative(ctx.user_negative.unwrap_or(MOSS_DEFAULT_NEGATIVE), ctx.actors.len());
    Ok((prompt_json, Some(negative)))
}

fn cast_negative(raw: &str, count: usize) -> String {
    let mut negative = clean_cast_negative(raw);
    if count >= 2 && !negative.to_ascii_lowercase().contains("duplicate character") {
        if !negative.is_empty() {
            negative.push_str(", ");
        }
        negative.push_str("duplicate character, clone");
    }
    negative
}

fn compile_anima(ctx: &CompileContext<'_>) -> (String, Option<String>) {
    let copyright_keys: HashSet<_> = ctx
        .actors
        .iter()
        .flat_map(|actor| &actor.copyright_tokens)
        .map(|token| normalize_key(token))
        .collect();

    let has_dark_skin = ctx
        .actors
        .iter()
        .flat_map(|actor| actor.identity_tokens.iter())
        .any(|token| conflicts_with_fair_skin(token))
        || conflicts_with_fair_skin(ctx.user_prompt_clean);

    let mut head = Vec::new();
    for q in ANIMA_DEFAULT_QUALITY {
        if !has_dark_skin || normalize_key(q) != "fair skin" {
            head.push((*q).to_owned());
        }
    }
    let identity_name_keys: HashSet<String> =
        ctx.identity_terms.iter().map(|term| normalize_key(term)).collect();
    head.extend(ctx.count_tags.iter().cloned());
    head.extend(ctx.actors.iter().flat_map(|actor| actor.character_tokens.iter().cloned()));
    head.extend(ctx.actors.iter().flat_map(|actor| actor.copyright_tokens.iter().cloned()));
    head.extend(ctx.shared_scene_tags.iter().cloned());
    head.extend(
        public_tags(&[ctx.user_prompt_clean])
            .into_iter()
            .filter(|token| !identity_name_keys.contains(&normalize_key(token))),
    );
    let shared_head = unique_tags(head).join(", ");

    let mut sections = vec![shared_head];
    for actor in ctx.actors {
        let mut block = actor.character_tokens.clone();
        block.extend(
            actor
                .identity_tokens
                .iter()
                .filter(|token| !copyright_keys.contains(&normalize_key(token)))
                .cloned(),
        );
        block.extend(actor.outfit_tokens.iter().cloned());
        if !actor.action.is_empty() {
            block.extend(public_tags(&[&actor.action]));
        }
        let joined = unique_tags(block).join(", ");
        if !joined.is_empty() {
            sections.push(joined);
        }
    }
    let mut lines = vec![sections.join(" BREAK ")];
    if !ctx.scene_prose_clean.is_empty() {
        lines.push(Cast.ensure_sentence(ctx.scene_prose_clean));
    }
    if !ctx.ref_caption_clean.is_empty() && ctx.ref_caption_clean != ctx.scene_prose_clean {
        lines.push(Cast.ensure_sentence(ctx.ref_caption_clean));
    }
    if ctx.actors.len() > 1 {
        let direction_list = ctx
            .actors
            .iter()
            .map(|actor| {
                let outfit = actor.outfit_caption.trim().trim_end_matches(['.', '!', '?']);
                let details = [outfit, &actor.action]
                    .into_iter()
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if details.is_empty() { actor.name.clone() } else { format!("{} ({details})", actor.name) }
            })
            .collect::<Vec<_>>()
            .join("; ");
        lines.push(format!("From left to right: {}.", direction_list.trim_end_matches(['.', '!', '?'])));
    }
    if !ctx.interaction_clean.is_empty() {
        lines.push(Cast.ensure_sentence(ctx.interaction_clean));
    }
    let neg = ctx.user_negative.map(|raw| cast_negative(raw, ctx.actors.len()));
    (lines.join("\n"), neg)
}

fn compile_natural(ctx: &CompileContext<'_>) -> (String, Option<String>) {
    let mut sentences = Vec::new();
    let names = ctx.actors.iter().map(|actor| actor.name.as_str()).collect::<Vec<_>>().join(", ");
    if ctx.actors.len() > 1 {
        let layout_hint = if ctx.actors.len() >= 4 && ctx.formation == CastFormation::Staggered {
            "in a staggered two-row group composition"
        } else if ctx.formation == CastFormation::Close {
            "close together in an intimate group composition"
        } else {
            "side by side in the same frame"
        };
        sentences.push(format!(
            "Exactly {} characters appear in the frame ({names}) {layout_hint}, with no extra or duplicate characters",
            ctx.actors.len()
        ));
    }
    for actor in ctx.actors {
        sentences.push(Cast.join_sentences([&actor.identity_caption, &actor.outfit_caption, &actor.action]));
    }
    sentences
        .extend([ctx.interaction_clean, ctx.user_prompt_clean, ctx.scene_prose_clean].map(str::to_owned));
    if !ctx.ref_caption_clean.is_empty() && ctx.ref_caption_clean != ctx.scene_prose_clean {
        sentences.push(ctx.ref_caption_clean.to_owned());
    }
    if !ctx.reference_scene_tags.is_empty() {
        let details = ctx.reference_scene_tags.join(", ").replace('_', " ");
        sentences.push(format!("Scene details: {details}"));
    }
    if let Some(scene) = ctx.scene_ctx
        && !scene.camera.is_empty()
        && scene.camera.is_ascii()
    {
        sentences.push(format!("Camera framing: {}", scene.camera));
    }
    if ctx.actors.len() > 1 {
        sentences.push(format!("Arranged from left to right: {names}"));
    }
    let prompt = Cast.join_sentences(sentences);
    let neg = ctx.user_negative.map(clean_cast_negative);
    (prompt, neg)
}
