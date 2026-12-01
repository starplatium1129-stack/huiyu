use super::clean::{
    CastFormation, clean_cast_negative, conflicts_with_fair_skin, ensure_sentence, join_sentences,
    normalize_key, public_tags, unique_tags,
};
use super::layout_bind::{MossCastSubject, build_moss_cast_layout};
use ref_layout::ParsedReferenceLayout;
use super::{ResolvedActor, SceneContext};
use super::super::*;
use std::collections::HashSet;

const ANIMA_DEFAULT_QUALITY: &[&str] = &[
    "masterpiece",
    "best quality",
    "very aesthetic",
    "newest",
    "absurdres",
    "highres",
];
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
    let subjects: Vec<MossCastSubject> = ctx
        .actors
        .iter()
        .map(|actor| {
            let full_caption = [
                actor.identity_caption.as_str(),
                actor.outfit_caption.as_str(),
                actor.action.as_str(),
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
            MossCastSubject {
                name: actor.name.clone(),
                caption: full_caption,
                identity_caption: actor.identity_caption.clone(),
                outfit_caption: actor.outfit_caption.clone(),
                outfit_explicit: actor.outfit_explicit,
                action: actor.action.clone(),
                custom_bbox: actor.bbox,
            }
        })
        .collect();

    let mut common_parts = Vec::new();
    if !ctx.interaction_clean.is_empty() {
        common_parts.push(ensure_sentence(ctx.interaction_clean));
    }
    if !ctx.user_prompt_clean.is_empty() {
        common_parts.push(ctx.user_prompt_clean.to_owned());
    }
    if !ctx.scene_prose_clean.is_empty() {
        common_parts.push(ctx.scene_prose_clean.to_owned());
    }
    if !ctx.ref_caption_clean.is_empty() && ctx.ref_caption_clean != ctx.user_prompt_clean {
        common_parts.push(ctx.ref_caption_clean.to_owned());
    }
    let mut summary_tags = ctx.count_tags.to_vec();
    summary_tags.extend(ctx.shared_scene_tags.iter().map(|t| t.replace('_', " ")));
    if !summary_tags.is_empty() {
        common_parts.push(unique_tags(summary_tags).join(", "));
    }

    let prompt_json = build_moss_cast_layout(
        &subjects,
        ctx.width,
        ctx.height,
        ctx.formation,
        ctx.parsed_ref_layout,
        ctx.identity_terms,
        common_parts,
    )?;
    let mut neg = match ctx.user_negative {
        Some(custom_neg) => clean_cast_negative(custom_neg),
        None => clean_cast_negative(MOSS_DEFAULT_NEGATIVE),
    };
    if ctx.actors.len() >= 2 && !neg.to_ascii_lowercase().contains("duplicate character") {
        if !neg.is_empty() {
            neg.push_str(", ");
        }
        neg.push_str("duplicate character, clone");
    }
    Ok((prompt_json, Some(neg)))
}

fn compile_anima(ctx: &CompileContext<'_>) -> (String, Option<String>) {
    let character_tokens = unique_tags(
        ctx.actors
            .iter()
            .flat_map(|actor| actor.character_tokens.iter().cloned()),
    );
    let copyright_tokens = unique_tags(
        ctx.actors
            .iter()
            .flat_map(|actor| actor.copyright_tokens.iter().cloned()),
    );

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
    let identity_name_keys: HashSet<String> = ctx
        .identity_terms
        .iter()
        .map(|term| normalize_key(term))
        .collect();
    head.extend(ctx.count_tags.iter().cloned());
    head.extend(character_tokens.iter().cloned());
    head.extend(copyright_tokens.iter().cloned());
    head.extend(ctx.shared_scene_tags.iter().cloned());
    head.extend(
        public_tags(&[ctx.user_prompt_clean])
            .into_iter()
            .filter(|token| !identity_name_keys.contains(&normalize_key(token))),
    );
    let shared_head = unique_tags(head).join(", ");

    let mut sections = vec![shared_head];
    for actor in ctx.actors {
        let mut block = Vec::new();
        block.extend(actor.character_tokens.iter().cloned());
        for token in &actor.identity_tokens {
            if !actor
                .character_tokens
                .iter()
                .any(|name| normalize_key(name) == normalize_key(token))
                && !copyright_tokens
                    .iter()
                    .any(|work| normalize_key(work) == normalize_key(token))
            {
                block.push(token.clone());
            }
        }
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
        lines.push(ensure_sentence(ctx.scene_prose_clean));
    }
    if !ctx.ref_caption_clean.is_empty() && ctx.ref_caption_clean != ctx.scene_prose_clean {
        lines.push(ensure_sentence(ctx.ref_caption_clean));
    }
    if ctx.actors.len() > 1 {
        let direction_list = ctx
            .actors
            .iter()
            .map(|actor| {
                let mut details = Vec::new();
                let outfit = actor.outfit_caption.trim().trim_end_matches(['.', '!', '?']);
                if !outfit.is_empty() {
                    details.push(outfit.to_owned());
                }
                if !actor.action.is_empty() {
                    details.push(actor.action.clone());
                }
                if details.is_empty() {
                    actor.name.clone()
                } else {
                    format!("{} ({})", actor.name, details.join(", "))
                }
            })
            .collect::<Vec<_>>()
            .join("; ");
        lines.push(format!(
            "From left to right: {}.",
            direction_list.trim_end_matches(['.', '!', '?'])
        ));
    }
    if !ctx.interaction_clean.is_empty() {
        lines.push(ensure_sentence(ctx.interaction_clean));
    }
    let neg = ctx.user_negative.map(|raw| {
        let mut cleaned = clean_cast_negative(raw);
        if ctx.actors.len() >= 2 && !cleaned.to_ascii_lowercase().contains("duplicate character") {
            if !cleaned.is_empty() {
                cleaned.push_str(", ");
            }
            cleaned.push_str("duplicate character, clone");
        }
        cleaned
    });
    (lines.join("\n"), neg)
}

fn compile_natural(ctx: &CompileContext<'_>) -> (String, Option<String>) {
    let mut sentences = Vec::new();
    if ctx.actors.len() > 1 {
        let names = ctx
            .actors
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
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
        let mut parts = vec![actor.identity_caption.clone()];
        if !actor.outfit_caption.is_empty() {
            parts.push(actor.outfit_caption.clone());
        }
        if !actor.action.is_empty() {
            parts.push(actor.action.clone());
        }
        sentences.push(join_sentences(parts));
    }
    if !ctx.interaction_clean.is_empty() {
        sentences.push(ctx.interaction_clean.to_owned());
    }
    if !ctx.user_prompt_clean.is_empty() {
        sentences.push(ctx.user_prompt_clean.to_owned());
    }
    if !ctx.scene_prose_clean.is_empty() {
        sentences.push(ctx.scene_prose_clean.to_owned());
    }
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
        let order = ctx
            .actors
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        sentences.push(format!("Arranged from left to right: {order}"));
    }
    let prompt = join_sentences(sentences);
    let neg = ctx.user_negative.map(clean_cast_negative);
    (prompt, neg)
}

pub(super) mod ref_layout {
    use super::super::super::*;

    const MAX_LAYOUT_ITEMS: usize = 16;

    pub(in super::super) struct NormalizedRefItem {
        pub(in super::super) label: String,
        pub(in super::super) caption: String,
        pub(in super::super) clothing: Option<String>,
        pub(in super::super) pose: Option<String>,
        pub(in super::super) text: Option<String>,
        /// Normalized [y1, x1, y2, x2] in 0.0..=1.0
        pub(in super::super) bbox: [f64; 4],
    }

    pub(in super::super) struct ParsedReferenceLayout {
        pub(in super::super) canvas: String,
        pub(in super::super) scene: Option<String>,
        pub(in super::super) summary_caption: Option<String>,
        pub(in super::super) items: Vec<NormalizedRefItem>,
    }

    pub(in super::super) fn reference_people(layout: Option<&ParsedReferenceLayout>) -> Vec<&NormalizedRefItem> {
        let mut people: Vec<_> = layout
            .into_iter()
            .flat_map(|layout| &layout.items)
            .filter(|item| item.label == "character")
            .collect();
        people.sort_by(|a, b| (a.bbox[1] + a.bbox[3]).total_cmp(&(b.bbox[1] + b.bbox[3])));
        people
    }

    pub(in super::super) fn parse_reference_layout(
        value: &Value,
        target_width: u64,
        target_height: u64,
    ) -> Result<ParsedReferenceLayout> {
        let root = value
            .as_object()
            .ok_or_else(|| ApiError::invalid("layout 必须是 JSON 对象"))?;
        let object = root
            .get("assistLayout")
            .and_then(Value::as_object)
            .unwrap_or(root);

        let space = object.get("bbox_coord_space").and_then(Value::as_str);
        let format = object.get("bbox_format").and_then(Value::as_str);
        let ref_w = object
            .get("width")
            .and_then(Value::as_u64)
            .filter(|w| *w > 0)
            .unwrap_or(target_width) as f64;
        let ref_h = object
            .get("height")
            .and_then(Value::as_u64)
            .filter(|h| *h > 0)
            .unwrap_or(target_height) as f64;

        let summary_obj = object.get("summary").and_then(Value::as_object);
        let canvas = summary_obj
            .and_then(|summary| summary.get("canvas"))
            .or_else(|| object.get("canvas"))
            .and_then(Value::as_str)
            .filter(|c| matches!(*c, "single" | "multi_panel" | "collage"))
            .unwrap_or("single")
            .to_owned();
        let scene = object
            .get("scene")
            .or_else(|| root.get("scene"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let summary_caption = summary_obj
            .and_then(|summary| summary.get("caption"))
            .or_else(|| object.get("caption"))
            .or_else(|| root.get("caption"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let raw_items = object
            .get("items")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty() && items.len() <= MAX_LAYOUT_ITEMS)
            .ok_or_else(|| ApiError::invalid("参考布局的 items 须包含 1–16 个元素"))?;

        let mut items = Vec::with_capacity(raw_items.len());
        for (index, item) in raw_items.iter().enumerate() {
            let ordinal = index + 1;
            let item_obj = item
                .as_object()
                .ok_or_else(|| ApiError::invalid(format!("参考布局第 {ordinal} 项必须是对象")))?;
            let label = item_obj
                .get("label")
                .and_then(Value::as_str)
                .filter(|label| matches!(*label, "character" | "object" | "text"))
                .ok_or_else(|| {
                    ApiError::invalid(format!(
                        "参考布局第 {ordinal} 项的 label 仅支持 character、object 或 text"
                    ))
                })?;
            let caption = item_obj
                .get("caption")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let clothing = item_obj
                .get("clothing")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let pose = item_obj
                .get("pose")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let text = item_obj
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if label == "text" && text.is_none() {
                return Err(ApiError::invalid(format!(
                    "参考布局第 {ordinal} 项 label=text 时必须提供非空 text"
                )));
            }
            let raw_box = parse_box4(item_obj.get("bbox"), ordinal)?;
            let bbox = normalize_box_to_unit(raw_box, space, format, ref_w, ref_h, ordinal)?;
            items.push(NormalizedRefItem {
                label: label.to_owned(),
                caption,
                clothing,
                pose,
                text,
                bbox,
            });
        }
        Ok(ParsedReferenceLayout {
            canvas,
            scene,
            summary_caption,
            items,
        })
    }

    fn parse_box4(value: Option<&Value>, ordinal: usize) -> Result<[f64; 4]> {
        let arr = value
            .and_then(Value::as_array)
            .filter(|coords| coords.len() == 4)
            .ok_or_else(|| {
                ApiError::invalid(format!("参考布局第 {ordinal} 项的 bbox 必须是 4 个数字"))
            })?;
        let mut coords = [0.0; 4];
        for (slot, raw) in coords.iter_mut().zip(arr.iter()) {
            *slot = raw
                .as_f64()
                .filter(|n| n.is_finite())
                .ok_or_else(|| {
                    ApiError::invalid(format!("参考布局第 {ordinal} 项的 bbox 包含无效数字"))
                })?;
        }
        if !(coords[0] < coords[2] && coords[1] < coords[3]) {
            return Err(ApiError::invalid(format!(
                "参考布局第 {ordinal} 项的 bbox 结束坐标必须大于起始坐标"
            )));
        }
        Ok(coords)
    }

    fn normalize_box_to_unit(
        coords: [f64; 4],
        space: Option<&str>,
        format: Option<&str>,
        ref_w: f64,
        ref_h: f64,
        ordinal: usize,
    ) -> Result<[f64; 4]> {
        let unit = match (space, format) {
            (None | Some("normalized" | "rel_0_1"), None | Some("yxyx")) => coords,
            (Some("normalized" | "rel_0_1"), Some("xyxy")) => {
                [coords[1], coords[0], coords[3], coords[2]]
            }
            (Some("rel_1000"), None | Some("yxyx")) => [
                coords[0] / 1000.0,
                coords[1] / 1000.0,
                coords[2] / 1000.0,
                coords[3] / 1000.0,
            ],
            (Some("rel_1000"), Some("xyxy")) => [
                coords[1] / 1000.0,
                coords[0] / 1000.0,
                coords[3] / 1000.0,
                coords[2] / 1000.0,
            ],
            (Some("abs"), Some("xyxy")) => [
                coords[1] / ref_h,
                coords[0] / ref_w,
                coords[3] / ref_h,
                coords[2] / ref_w,
            ],
            (Some("abs_centralized"), Some("yxyx")) => [
                (coords[0] + ref_h / 2.0) / ref_h,
                (coords[1] + ref_w / 2.0) / ref_w,
                (coords[2] + ref_h / 2.0) / ref_h,
                (coords[3] + ref_w / 2.0) / ref_w,
            ],
            _ => {
                return Err(ApiError::invalid(
                    "参考布局坐标支持 abs_centralized/yxyx、abs/xyxy、normalized(0..1)/yxyx(或xyxy) 或 rel_1000/yxyx(或xyxy)",
                ));
            }
        };
        if !((0.0..=1.0).contains(&unit[0])
            && (0.0..=1.0).contains(&unit[2])
            && unit[0] < unit[2]
            && (0.0..=1.0).contains(&unit[1])
            && (0.0..=1.0).contains(&unit[3])
            && unit[1] < unit[3])
        {
            return Err(ApiError::invalid(format!(
                "参考布局第 {ordinal} 项的坐标超出有效画幅范围"
            )));
        }
        Ok(unit)
    }
}
