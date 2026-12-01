
use super::clean::{CastFormation, clean_cast_prose, clean_moss_reference_prose, ensure_sentence};
use super::ref_layout::{ParsedReferenceLayout, reference_people};
use super::super::*;
use reference_outfit::{format_outfit_clause, reference_clothing_and_pose};
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

const MAX_LAYOUT_ITEMS: usize = 16;
const MAX_PROMPT_UTF16: usize = 12_000;

static RE_TRAITS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bwith\s+([^.;]+)").unwrap());

pub(super) fn reference_performance(item: &super::ref_layout::NormalizedRefItem, identity_terms: &[String]) -> (String, String) {
    reference_clothing_and_pose(item, identity_terms)
}

pub(super) struct MossCastSubject {
    pub(super) name: String,
    pub(super) caption: String,
    pub(super) identity_caption: String,
    pub(super) outfit_caption: String,
    pub(super) outfit_explicit: bool,
    pub(super) action: String,
    pub(super) custom_bbox: Option<[f64; 4]>,
}

pub(super) fn moss_normalized_box(width: u64, height: u64, [y1, x1, y2, x2]: [f64; 4]) -> [i64; 4] {
    let (w, h) = (width as f64, height as f64);
    let (half_w, half_h) = (w / 2.0, h / 2.0);
    let (min_y, max_y) = ((-half_h).ceil() as i64, half_h.floor() as i64);
    let (min_x, max_x) = ((-half_w).ceil() as i64, half_w.floor() as i64);
    let clamp01 = |n: f64| if n.is_finite() { n.clamp(0.0, 1.0) } else { 0.0 };
    let clamp_int = |v: f64, lo: i64, hi: i64| (v.round() as i64).clamp(lo, hi);

    let [ny1, nx1, ny2, nx2] = [y1, x1, y2, x2].map(clamp01);
    let mut top = clamp_int(ny1 * h - half_h, min_y, max_y - 1);
    let mut bottom = clamp_int(ny2 * h - half_h, min_y + 1, max_y);
    if bottom <= top {
        if top < max_y { bottom = top + 1; } else { top = bottom - 1; }
    }
    let mut left = clamp_int(nx1 * w - half_w, min_x, max_x - 1);
    let mut right = clamp_int(nx2 * w - half_w, min_x + 1, max_x);
    if right <= left {
        if left < max_x { right = left + 1; } else { left = right - 1; }
    }
    [top, left, bottom, right]
}

fn row_unit_boxes(length: usize, top: f64, left: f64, bottom: f64, right: f64, overlap: f64) -> Vec<[f64; 4]> {
    let n = length as f64;
    let span = (right - left) / (n - overlap * (n - 1.0));
    (0..length)
        .map(|index| {
            let start = left + (index as f64) * span * (1.0 - overlap);
            [top, start, bottom, start + span]
        })
        .collect()
}

fn uses_two_rows(count: usize, formation: CastFormation) -> bool {
    count >= 4 && matches!(formation, CastFormation::Staggered | CastFormation::Close)
}

fn moss_cast_unit_boxes(count: usize, formation: CastFormation) -> Vec<[f64; 4]> {
    if uses_two_rows(count, formation) {
        let overlap = if formation == CastFormation::Close { 0.08 } else { 0.02 };
        let mut front = row_unit_boxes(2, 0.46, if count == 4 { 0.02 } else { 0.14 }, 1.0, if count == 4 { 0.98 } else { 0.86 }, overlap);
        let rear = row_unit_boxes(count - 2, 0.02, if count == 4 { 0.18 } else { 0.01 }, 0.58, if count == 4 { 0.82 } else { 0.99 }, overlap);
        front.extend(rear);
        return front;
    }
    if formation == CastFormation::Close && count >= 2 {
        let (left, right, overlap) = if count == 2 { (0.04, 0.96, 0.12) } else { (0.02, 0.98, 0.08) };
        return row_unit_boxes(count, 0.0, left, 1.0, right, overlap);
    }
    row_unit_boxes(count, 0.0, 0.01, 1.0, 0.99, 0.0)
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(c) => format!("{}{}", c.to_lowercase(), chars.as_str()),
        None => String::new(),
    }
}

fn upper_first(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

fn box_area(b: [f64; 4]) -> f64 {
    (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0)
}

fn spatial_slot_label(index: usize, count: usize, box4: [f64; 4], all: &[[f64; 4]], formation: CastFormation, use_reference: bool) -> String {
    if count <= 1 {
        return String::new();
    }
    if !use_reference && uses_two_rows(count, formation) {
        return match (count, index) {
            (_, 0) => "In the front left",
            (_, 1) => "In the front right",
            (4, 2) => "In the back left",
            (4, 3) => "In the back right",
            (_, 2) => "In the back left",
            (_, 3) => "In the back center",
            _ => "In the back right",
        }.to_owned();
    }
    let base = match count {
        2 => if index == 0 { "On the left" } else { "On the right" },
        3 => match index { 0 => "On the left", 1 => "In the center", _ => "On the right" },
        4 => match index { 0 => "On the far left", 1 => "In the center-left", 2 => "In the center-right", _ => "On the far right" },
        _ => match index { 0 => "On the far left", 1 => "In the left-center", 2 => "In the center", 3 => "In the right-center", _ => "On the far right" },
    };
    if !use_reference || all.len() < 2 {
        return base.to_owned();
    }
    let my_area = box_area(box4);
    let max_area = all.iter().map(|b| box_area(*b)).fold(0.0_f64, f64::max);
    let min_area = all.iter().map(|b| box_area(*b)).fold(f64::INFINITY, f64::min);
    if max_area >= min_area * 2.5 {
        if my_area >= max_area * 0.72 {
            return format!("{base} foreground");
        }
        if my_area <= max_area * 0.35 {
            return format!("{base} background");
        }
    }
    base.to_owned()
}

fn concise_actor_summary(subject: &MossCastSubject, slot: &str, outfit: &str) -> String {
    let identity = clean_cast_prose(if subject.identity_caption.is_empty() { &subject.caption } else { &subject.identity_caption });
    let identity = identity.trim_end_matches(['.', '!', '?']).trim();
    let name = if subject.name.trim().is_empty() { "character" } else { subject.name.trim() };
    let short_trait = RE_TRAITS
        .captures(identity)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().split(',').map(str::trim).filter(|s| !s.is_empty()).take(2).collect::<Vec<_>>().join(", "))
        .unwrap_or_default();
    let who = if short_trait.is_empty() { name.to_owned() } else { format!("{name} ({short_trait})") };
    let prefix = if slot.is_empty() { String::new() } else { format!("{}, ", lower_first(slot)) };
    if outfit.is_empty() { format!("{prefix}{who}") } else { format!("{prefix}{who} {outfit}") }
}

fn build_actor_item_caption(subject: &MossCastSubject, slot: &str, outfit: &str, pose: &str) -> String {
    let identity = clean_cast_prose(if subject.identity_caption.is_empty() { &subject.caption } else { &subject.identity_caption });
    let identity = identity.trim_end_matches(['.', '!', '?']).trim();
    let action = clean_cast_prose(&subject.action).trim_end_matches(['.', '!', '?']).trim().to_owned();
    let head = [identity, outfit].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    let mut sentences = Vec::new();
    if !head.is_empty() {
        let prefixed = if slot.is_empty() { head } else { format!("{slot}: {head}") };
        sentences.push(ensure_sentence(&prefixed));
    }
    if !pose.is_empty() { sentences.push(ensure_sentence(&upper_first(pose))); }
    if !action.is_empty() { sentences.push(ensure_sentence(&upper_first(&action))); }
    if sentences.is_empty() { "Character in this position.".to_owned() } else { sentences.join(" ") }
}

pub(super) fn build_moss_cast_layout(
    subjects: &[MossCastSubject],
    width: u64,
    height: u64,
    formation: CastFormation,
    reference: Option<&ParsedReferenceLayout>,
    identity_terms: &[String],
    common_caption_parts: Vec<String>,
) -> Result<String> {
    let ref_chars = reference_people(reference);
    let has_custom_bbox = subjects.iter().any(|subject| subject.custom_bbox.is_some());
    let use_reference = !has_custom_bbox && ref_chars.len() >= subjects.len();

    let make_item = |label: &str, caption: String, bbox: [i64; 4], text: Option<&str>| {
        let mut map = serde_json::Map::new();
        map.insert("label".into(), json!(label));
        map.insert("caption".into(), json!(caption));
        map.insert("bbox".into(), json!(bbox));
        if let Some(text) = text { map.insert("text".into(), json!(text)); }
        Value::Object(map)
    };

    let mut supplemental = Vec::new();
    if let Some(layout) = reference {
        for item in &layout.items {
            if item.label == "text" {
                let caption = clean_cast_prose(&clean_moss_reference_prose(&item.caption, identity_terms, false));
                supplemental.push(make_item(
                    "text",
                    if caption.is_empty() { "Visible lettering.".to_owned() } else { caption },
                    moss_normalized_box(width, height, item.bbox),
                    item.text.as_deref(),
                ));
            } else if use_reference && item.label == "object" {
                let caption = clean_cast_prose(&clean_moss_reference_prose(&item.caption, identity_terms, false));
                supplemental.push(make_item(
                    "object",
                    if caption.is_empty() { "Reference prop.".to_owned() } else { caption },
                    moss_normalized_box(width, height, item.bbox),
                    None,
                ));
            }
        }
    }

    let mut summary_entries = Vec::new();
    let (items, canvas, extra_people) = if use_reference {
        let first_target = if subjects.len() == 1 {
            ref_chars.iter().enumerate().max_by(|(_, a), (_, b)| box_area(a.bbox).total_cmp(&box_area(b.bbox)))
                .map_or(0, |(index, _)| index)
        } else {
            0
        };
        let targets = first_target..first_target + subjects.len();
        let target_boxes: Vec<[f64; 4]> = ref_chars[targets.clone()].iter().map(|item| item.bbox).collect();

        let mut actor_idx = 0;
        let mut out_items = Vec::new();
        for (index, item) in ref_chars.iter().enumerate() {
            let (reference_outfit, pose) = reference_clothing_and_pose(item, identity_terms);
            let caption = if targets.contains(&index) {
                let subject = &subjects[actor_idx];
                let slot = spatial_slot_label(actor_idx, subjects.len(), item.bbox, &target_boxes, formation, true);
                actor_idx += 1;
                let outfit = if subject.outfit_explicit || reference_outfit.is_empty() {
                    format_outfit_clause(&subject.outfit_caption)
                } else {
                    reference_outfit
                };
                summary_entries.push(concise_actor_summary(subject, &slot, &outfit));
                build_actor_item_caption(subject, &slot, &outfit, if subject.action.is_empty() { &pose } else { "" })
            } else {
                let intro = if reference_outfit.is_empty() {
                    "Supporting character in this position.".to_owned()
                } else {
                    format!("Supporting character, {reference_outfit}.")
                };
                if pose.is_empty() { intro } else { format!("{intro} {}", ensure_sentence(&upper_first(&pose))) }
            };
            out_items.push(make_item("character", caption, moss_normalized_box(width, height, item.bbox), None));
        }
        let room = MAX_LAYOUT_ITEMS.saturating_sub(out_items.len());
        out_items.extend(supplemental.into_iter().take(room));
        (out_items, reference.map(|r| r.canvas.clone()).unwrap_or_else(|| "single".to_owned()), ref_chars.len().saturating_sub(subjects.len()))
    } else {
        let default_units = moss_cast_unit_boxes(subjects.len(), formation);
        let unit_boxes: Vec<[f64; 4]> = subjects.iter().zip(&default_units).map(|(s, d)| s.custom_bbox.unwrap_or(*d)).collect();
        let mut out_items: Vec<Value> = subjects
            .iter()
            .enumerate()
            .map(|(idx, subject)| {
                let slot = spatial_slot_label(idx, subjects.len(), unit_boxes[idx], &unit_boxes, formation, false);
                let outfit = format_outfit_clause(&subject.outfit_caption);
                let pose = if ref_chars.len() > 1 && subject.action.is_empty() {
                    ref_chars.get(idx).map(|item| reference_clothing_and_pose(item, identity_terms).1).unwrap_or_default()
                } else {
                    String::new()
                };
                summary_entries.push(concise_actor_summary(subject, &slot, &outfit));
                make_item(
                    "character",
                    build_actor_item_caption(subject, &slot, &outfit, &pose),
                    moss_normalized_box(width, height, unit_boxes[idx]),
                    None,
                )
            })
            .collect();
        let room = MAX_LAYOUT_ITEMS.saturating_sub(out_items.len());
        out_items.extend(supplemental.into_iter().take(room));
        (out_items, "single".to_owned(), 0)
    };

    let mut summary_lines = Vec::new();
    let mut seen_lines = HashSet::new();
    let total_count = subjects.len() + extra_people;
    if subjects.len() >= 2 {
        let anchor = format!(
            "Exactly {total_count} distinct characters appear in the scene, each keeping their assigned hair, eyes, and outfit: {}.",
            summary_entries.join("; ")
        );
        seen_lines.insert(anchor.clone());
        summary_lines.push(anchor);
    }
    if extra_people == 1 {
        let line = "One additional supporting character appears in the frame.".to_owned();
        if seen_lines.insert(line.clone()) { summary_lines.push(line); }
    } else if extra_people > 1 {
        let line = format!("{extra_people} additional supporting characters appear in the frame.");
        if seen_lines.insert(line.clone()) { summary_lines.push(line); }
    }
    for part in common_caption_parts {
        let cleaned = clean_cast_prose(&part);
        if !cleaned.is_empty() && seen_lines.insert(cleaned.clone()) {
            summary_lines.push(cleaned);
        }
    }
    let summary_caption = if summary_lines.is_empty() { "Group portrait.".to_owned() } else { summary_lines.join("\n") };

    let rendered = serde_json::to_string_pretty(&json!({
        "summary": { "canvas": canvas, "caption": summary_caption },
        "items": items,
        "bbox_coord_space": "abs_centralized",
        "bbox_format": "yxyx",
    }))?;
    if rendered.encode_utf16().count() > MAX_PROMPT_UTF16 {
        return Err(ApiError::invalid("编译后的 MOSS 多人布局 JSON 超过 12000 字符上限，请精简场景或角色动作描述"));
    }
    Ok(rendered)
}

mod reference_outfit {
    use super::super::clean::{clean_cast_prose, clean_moss_reference_prose, is_wardrobe_token};
    use super::super::ref_layout::NormalizedRefItem;
    use super::lower_first;
    use regex::Regex;
    use std::sync::LazyLock;

    static RE_LEAD_WRAP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:the |a |an )?(?:(?:foreground|background|left|right|central|center|front|rear|far|near) )*([a-z]+)-(wrapped|clad)\s+(?:character|subject|person|figure|woman|man|girl|boy)\b[,]?\s*")
            .unwrap()
    });
    static RE_LEAD_SUBJ: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:the |a |an )?(?:(?:foreground|background|left|right|central|center|front|rear|far|near|seated|standing|leaning|smiling|grinning|laughing) )*(?:character|subject|person|figure|woman|man|girl|boy)|she|he|they)\b(?:(?:\s*,\s*)|\s+(?:is|are)\s+|\s+)?")
            .unwrap()
    });
    static RE_MID_SUBJ: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)([.!?]\s+)(?:the |a |an )?(?:(?:left|right|central|center|foreground|background) )?(?:character|subject|person|figure)\s+")
            .unwrap()
    });
    static RE_REF_VERB_OUTFIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|[,;.]\s*|\s+)(?:(?:is|are)\s+)?((?:wears?|wearing|dressed in|clad in|outfitted in|wrapped in|draped in)\s+[^.!?;]+)")
            .unwrap()
    });
    static RE_REF_AFTER_CLOTHES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:\s+(?:while|beside|near|next to|in front of|at (?:a|an|the))\s+|",
            r"(?:\s*,\s*|\s+and\s+)(?:hold(?:s|ing)|stand(?:s|ing)|sit(?:s|ting)|seated|lean(?:s|ing)|walk(?:s|ing)|look(?:s|ing)|smil(?:es|ing)|laugh(?:s|ing)|glanc(?:es|ing)|rest(?:s|ing)|bracing|raising|reaching|kneeling|lying|turning|turned|wading)\b)",
        ))
        .unwrap()
    });
    static RE_REF_IN_OUTFIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^in\s+((?:a|an|the)\s+[^,.;!?]+?)(?:\s*,\s*|\s+(?:standing|stands?|sitting|sits?|seated|leaning|leans?|lying|lies|kneeling|holding|smiling|laughing|looking|glancing|turning|turned|walking|running|wading|facing|posing|tilting|tilts?)\b|[.!?;]|$)")
            .unwrap()
    });
    static RE_REF_STATE_OUTFIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b((?:(?:fully|completely|entirely|totally)\s+)?(?:nude|naked|unclothed|topless|bottomless|shirtless)|without (?:any )?clothes)\b")
            .unwrap()
    });
    static RE_OUTFIT_VERB: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:wearing|dressed|clad|wrapped|draped|in\s+(?:a|an|the)\b|(?:(?:fully|completely|entirely|totally)\s+)?(?:nude|naked|topless|bottomless|shirtless|unclothed)|without (?:any )?clothes)\b")
            .unwrap()
    });

    static RE_WEAR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(?:wears?|is wearing)\s+").unwrap());
    static RE_FRAGMENT_LINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(?:and|with)\s+").unwrap());
    static RE_ACTION_FRAGMENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)^(?:hold(?:s|ing)|carry(?:ing|s)|carries|clutch(?:es|ing)|hang(?:s|ing)|stand(?:s|ing)|",
            r"sit(?:s|ting)|seated|lean(?:s|ing)|walk(?:s|ing)|look(?:s|ing)|smil(?:es|ing)|",
            r"laugh(?:s|ing)|glanc(?:es|ing)|rest(?:s|ing)|rais(?:es|ing)|reaching|kneeling|lying|turning|",
            r"touch(?:es|ing)|pull(?:s|ing)|tak(?:es|ing)|fac(?:es|ing)|waving)\b",
        ))
        .unwrap()
    });

    pub(super) fn format_outfit_clause(raw: &str) -> String {
        let cleaned = clean_cast_prose(raw);
        let cleaned = cleaned.trim_end_matches(['.', '!', '?']).trim();
        if matches!(cleaned.to_ascii_lowercase().as_str(),
            "" | "none" | "n/a" | "unknown" | "not visible" | "not shown" | "out of frame"
                | "no visible clothing" | "clothing not visible" | "clothing is not visible"
                | "not clearly visible" | "not discernible" | "unspecified"
        ) {
            return String::new();
        }
        if let Some(wear) = RE_WEAR.find(cleaned) {
            return format!("wearing {}", &cleaned[wear.end()..]);
        }
        if RE_OUTFIT_VERB.is_match(cleaned) {
            return lower_first(cleaned);
        }
        let body = if cleaned.starts_with("A ") || cleaned.starts_with("An ") || cleaned.starts_with("The ") {
            lower_first(cleaned)
        } else {
            cleaned.to_owned()
        };
        format!("wearing {body}")
    }

    fn strip_leading_reference_subject(raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        let replaced = RE_LEAD_WRAP.replace(trimmed, |cap: &regex::Captures<'_>| {
            if cap[2].eq_ignore_ascii_case("wrapped") {
                format!("wrapped in a {}, ", &cap[1])
            } else {
                format!("in a {}, ", &cap[1])
            }
        });
        let stripped = RE_LEAD_SUBJ.replace(&replaced, "");
        let mid_clean = RE_MID_SUBJ.replace_all(&stripped, "$1");
        mid_clean.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';')).trim().to_owned()
    }

    fn extract_reference_outfit_and_pose(raw: &str) -> (String, String) {
        let text = strip_leading_reference_subject(&clean_cast_prose(raw));
        if text.is_empty() {
            return (String::new(), String::new());
        }
        if let Some(cap) = RE_REF_VERB_OUTFIT.captures(&text)
            && let (Some(full), Some(inner)) = (cap.get(0), cap.get(1))
        {
            let mut clause = inner.as_str().trim().to_owned();
            let mut tail = String::new();
            if let Some(rest) = RE_REF_AFTER_CLOTHES.find(&clause)
                && rest.start() > 0
            {
                tail = clause[rest.start()..].to_owned();
                clause = clause[..rest.start()].trim().to_owned();
            }
            let sep = full.as_str().chars().next().filter(|c| matches!(c, '.' | '!' | '?' | ';')).map(|c| c.to_string()).unwrap_or_default();
            let pose = clean_cast_prose(&format!("{}{sep} {tail} {}", &text[..full.start()], &text[full.end()..]));
            return (format_outfit_clause(&clause), pose);
        }
        if let Some(cap) = RE_REF_IN_OUTFIT.captures(&text)
            && let (Some(full), Some(inner)) = (cap.get(0), cap.get(1))
            && is_wardrobe_token(inner.as_str())
        {
            let outfit = format_outfit_clause(&format!("wearing {}", inner.as_str().trim()));
            let end = if full.as_str().ends_with(|c: char| c.is_ascii_alphabetic()) {
                inner.end()
            } else {
                full.end()
            };
            let pose = clean_cast_prose(&text[end..]);
            return (outfit, pose);
        }
        if let Some(cap) = RE_REF_STATE_OUTFIT.captures(&text)
            && let (Some(full), Some(inner)) = (cap.get(0), cap.get(1))
        {
            let pose = clean_cast_prose(&format!("{} {}", &text[..full.start()], &text[full.end()..]));
            return (inner.as_str().trim().to_ascii_lowercase(), pose);
        }
        (String::new(), text)
    }

    fn split_clothing_fragments(text: &str, mut outfit: String) -> (String, String) {
        let mut pose = String::new();
        for fragment in text.split_inclusive([',', ';', '.', '!', '?']) {
            let bare = fragment.trim().trim_end_matches([',', ';', '.', '!', '?']).trim();
            let item = RE_FRAGMENT_LINK.replace(bare, "");
            if is_wardrobe_token(&item) && !RE_ACTION_FRAGMENT.is_match(&item) {
                if outfit.is_empty() {
                    outfit = format_outfit_clause(&item);
                } else {
                    outfit.push_str(", ");
                    outfit.push_str(&item);
                }
            } else {
                pose.push_str(fragment);
            }
        }
        (outfit, pose)
    }

    pub(super) fn reference_clothing_and_pose(
        item: &NormalizedRefItem,
        identity_terms: &[String],
    ) -> (String, String) {
        let (legacy_outfit, legacy_pose) = extract_reference_outfit_and_pose(&item.caption);
        let (legacy_outfit, legacy_pose) = split_clothing_fragments(&legacy_pose, legacy_outfit);
        let clothing_only = |text: &str| {
            let cleaned = strip_leading_reference_subject(&clean_moss_reference_prose(text, identity_terms, false));
            let description = cleaned.split([',', ';', '.', '!', '?'])
                .map(str::trim)
                .filter(|part| !part.is_empty() && !RE_ACTION_FRAGMENT.is_match(part))
                .collect::<Vec<_>>()
                .join(", ");
            format_outfit_clause(&description)
        };
        let structured_outfit = item.clothing.as_deref()
            .map(clothing_only)
            .unwrap_or_default();
        let clean_pose = |text: &str| {
            strip_leading_reference_subject(&clean_moss_reference_prose(text, identity_terms, true))
        };
        let structured_pose = item.pose.as_deref().map(|text| {
            let (_, pose) = extract_reference_outfit_and_pose(text);
            let (_, pose) = split_clothing_fragments(&pose, String::new());
            clean_pose(&pose)
        }).unwrap_or_default();
        (
            if structured_outfit.is_empty() { clothing_only(&legacy_outfit) } else { structured_outfit },
            if structured_pose.is_empty() { clean_pose(&legacy_pose) } else { structured_pose },
        )
    }
}
