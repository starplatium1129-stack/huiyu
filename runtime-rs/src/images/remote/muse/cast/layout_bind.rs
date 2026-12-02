use super::text::Prose::Cast;

use super::super::*;
use super::ResolvedActor;
use super::clean::{CastFormation, clean_moss_reference_prose};
use super::ref_layout::{ParsedReferenceLayout, reference_people};
use super::reference_outfit::{format_outfit_clause, reference_clothing_and_pose};
use layout::{MAX_LAYOUT_ITEMS, layout_item, render_layout, unit_to_pixels};
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

static RE_TRAITS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bwith\s+([^.;]+)").unwrap());

fn row_unit_boxes(
    length: usize,
    top: f64,
    left: f64,
    bottom: f64,
    right: f64,
    overlap: f64,
) -> Vec<[f64; 4]> {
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
        let mut front = row_unit_boxes(
            2,
            0.46,
            if count == 4 { 0.02 } else { 0.14 },
            1.0,
            if count == 4 { 0.98 } else { 0.86 },
            overlap,
        );
        let rear = row_unit_boxes(
            count - 2,
            0.02,
            if count == 4 { 0.18 } else { 0.01 },
            0.58,
            if count == 4 { 0.82 } else { 0.99 },
            overlap,
        );
        front.extend(rear);
        return front;
    }
    if formation == CastFormation::Close && count >= 2 {
        let (left, right, overlap) = if count == 2 { (0.04, 0.96, 0.12) } else { (0.02, 0.98, 0.08) };
        return row_unit_boxes(count, 0.0, left, 1.0, right, overlap);
    }
    row_unit_boxes(count, 0.0, 0.01, 1.0, 0.99, 0.0)
}

pub(super) fn lower_first(text: &str) -> String {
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

fn spatial_slot_label(
    index: usize,
    count: usize,
    box4: [f64; 4],
    all: &[[f64; 4]],
    formation: CastFormation,
    use_reference: bool,
) -> String {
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
        }
        .to_owned();
    }
    let base = match count {
        2 => {
            if index == 0 {
                "On the left"
            } else {
                "On the right"
            }
        }
        3 => match index {
            0 => "On the left",
            1 => "In the center",
            _ => "On the right",
        },
        4 => match index {
            0 => "On the far left",
            1 => "In the center-left",
            2 => "In the center-right",
            _ => "On the far right",
        },
        _ => match index {
            0 => "On the far left",
            1 => "In the left-center",
            2 => "In the center",
            3 => "In the right-center",
            _ => "On the far right",
        },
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

fn actor_identity(subject: &ResolvedActor) -> String {
    let identity = if subject.identity_caption.is_empty() {
        let fallback = [subject.outfit_caption.as_str(), &subject.action]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        Cast.clean(&fallback)
    } else {
        Cast.clean(&subject.identity_caption)
    };
    identity.trim_end_matches(['.', '!', '?']).trim().to_owned()
}

fn concise_actor_summary(identity: &str, name: &str, slot: &str, outfit: &str) -> String {
    let name = text::nonempty(name).unwrap_or("character");
    let short_trait = RE_TRAITS
        .captures(identity)
        .and_then(|c| c.get(1))
        .map(|m| {
            m.as_str()
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(2)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let who = if short_trait.is_empty() { name.to_owned() } else { format!("{name} ({short_trait})") };
    let prefix = if slot.is_empty() { String::new() } else { format!("{}, ", lower_first(slot)) };
    if outfit.is_empty() { format!("{prefix}{who}") } else { format!("{prefix}{who} {outfit}") }
}

fn actor_captions(subject: &ResolvedActor, slot: &str, outfit: &str, pose: &str) -> (String, String) {
    let identity = actor_identity(subject);
    let action = Cast.clean(&subject.action).trim_end_matches(['.', '!', '?']).trim().to_owned();
    let head =
        [identity.as_str(), outfit].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    let mut sentences = Vec::new();
    if !head.is_empty() {
        let prefixed = if slot.is_empty() { head } else { format!("{slot}: {head}") };
        sentences.push(Cast.ensure_sentence(&prefixed));
    }
    if !pose.is_empty() {
        sentences.push(Cast.ensure_sentence(&upper_first(pose)));
    }
    if !action.is_empty() {
        sentences.push(Cast.ensure_sentence(&upper_first(&action)));
    }
    let caption =
        if sentences.is_empty() { "Character in this position.".to_owned() } else { sentences.join(" ") };
    (concise_actor_summary(&identity, &subject.name, slot, outfit), caption)
}

pub(super) fn build_moss_cast_layout(
    subjects: &[ResolvedActor],
    width: u64,
    height: u64,
    formation: CastFormation,
    reference: Option<&ParsedReferenceLayout>,
    identity_terms: &[String],
    common_caption_parts: Vec<String>,
) -> Result<String> {
    let ref_chars = reference_people(reference);
    let has_custom_bbox = subjects.iter().any(|subject| subject.bbox.is_some());
    let use_reference = !has_custom_bbox && ref_chars.len() >= subjects.len();

    let make_item = |label: &str, caption: String, bbox, text: Option<&str>| {
        layout_item(label, &caption, unit_to_pixels(bbox, width, height), text)
    };
    let mut supplemental = Vec::new();
    for item in reference.into_iter().flat_map(|layout| &layout.items) {
        let (fallback, text) = match item.label.as_str() {
            "text" => ("Visible lettering.", item.text.as_deref()),
            "object" if use_reference => ("Reference prop.", None),
            _ => continue,
        };
        let caption = Cast.clean(&clean_moss_reference_prose(&item.caption, identity_terms, false));
        let caption = if caption.is_empty() { fallback.to_owned() } else { caption };
        supplemental.push(make_item(&item.label, caption, item.bbox, text));
    }

    let mut summary_entries = Vec::new();
    let (mut items, canvas, extra_people) = if use_reference {
        let first_target = if subjects.len() == 1 {
            ref_chars
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| box_area(a.bbox).total_cmp(&box_area(b.bbox)))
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
                let slot =
                    spatial_slot_label(actor_idx, subjects.len(), item.bbox, &target_boxes, formation, true);
                actor_idx += 1;
                let outfit = if subject.outfit_explicit || reference_outfit.is_empty() {
                    format_outfit_clause(&subject.outfit_caption)
                } else {
                    reference_outfit
                };
                let (summary, caption) = actor_captions(
                    subject,
                    &slot,
                    &outfit,
                    if subject.action.is_empty() { &pose } else { "" },
                );
                summary_entries.push(summary);
                caption
            } else {
                let intro = if reference_outfit.is_empty() {
                    "Supporting character in this position.".to_owned()
                } else {
                    format!("Supporting character, {reference_outfit}.")
                };
                if pose.is_empty() {
                    intro
                } else {
                    format!("{intro} {}", Cast.ensure_sentence(&upper_first(&pose)))
                }
            };
            out_items.push(make_item("character", caption, item.bbox, None));
        }
        (
            out_items,
            reference.map(|r| r.canvas.clone()).unwrap_or_else(|| "single".to_owned()),
            ref_chars.len().saturating_sub(subjects.len()),
        )
    } else {
        let default_units = moss_cast_unit_boxes(subjects.len(), formation);
        let unit_boxes: Vec<[f64; 4]> =
            subjects.iter().zip(&default_units).map(|(s, d)| s.bbox.unwrap_or(*d)).collect();
        let out_items: Vec<Value> = subjects
            .iter()
            .enumerate()
            .map(|(idx, subject)| {
                let slot =
                    spatial_slot_label(idx, subjects.len(), unit_boxes[idx], &unit_boxes, formation, false);
                let outfit = format_outfit_clause(&subject.outfit_caption);
                let pose = if ref_chars.len() > 1 && subject.action.is_empty() {
                    ref_chars
                        .get(idx)
                        .map(|item| reference_clothing_and_pose(item, identity_terms).1)
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                let (summary, caption) = actor_captions(subject, &slot, &outfit, &pose);
                summary_entries.push(summary);
                make_item("character", caption, unit_boxes[idx], None)
            })
            .collect();
        (out_items, "single".to_owned(), 0)
    };

    items.extend(supplemental.into_iter().take(MAX_LAYOUT_ITEMS.saturating_sub(items.len())));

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
        if seen_lines.insert(line.clone()) {
            summary_lines.push(line);
        }
    } else if extra_people > 1 {
        let line = format!("{extra_people} additional supporting characters appear in the frame.");
        if seen_lines.insert(line.clone()) {
            summary_lines.push(line);
        }
    }
    for part in common_caption_parts {
        let cleaned = Cast.clean(&part);
        if !cleaned.is_empty() && seen_lines.insert(cleaned.clone()) {
            summary_lines.push(cleaned);
        }
    }
    let summary_caption =
        if summary_lines.is_empty() { "Group portrait.".to_owned() } else { summary_lines.join("\n") };

    render_layout(
        &canvas,
        &summary_caption,
        items,
        "编译后的 MOSS 多人布局 JSON 超过 12000 字符上限，请精简场景或角色动作描述",
    )
}
