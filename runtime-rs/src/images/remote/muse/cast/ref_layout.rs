use super::super::*;

use layout::{CoordMode, item_label, layout_items, parse_box, valid_canvas, valid_relative_box};
use text::nonempty;

pub(super) struct NormalizedRefItem {
    pub(super) label: String,
    pub(super) caption: String,
    pub(super) clothing: Option<String>,
    pub(super) pose: Option<String>,
    pub(super) text: Option<String>,
    /// Normalized [y1, x1, y2, x2] in 0.0..=1.0
    pub(super) bbox: [f64; 4],
}

pub(super) struct ParsedReferenceLayout {
    pub(super) canvas: String,
    pub(super) scene: Option<String>,
    pub(super) summary_caption: Option<String>,
    pub(super) items: Vec<NormalizedRefItem>,
}

pub(super) fn reference_people(layout: Option<&ParsedReferenceLayout>) -> Vec<&NormalizedRefItem> {
    let mut people: Vec<_> = layout
        .into_iter()
        .flat_map(|layout| &layout.items)
        .filter(|item| item.label == "character")
        .collect();
    people.sort_by(|a, b| (a.bbox[1] + a.bbox[3]).total_cmp(&(b.bbox[1] + b.bbox[3])));
    people
}

pub(super) fn parse_reference_layout(
    value: &Value,
    target_width: u64,
    target_height: u64,
) -> Result<ParsedReferenceLayout> {
    let root = value.as_object().ok_or_else(|| ApiError::invalid("layout 必须是 JSON 对象"))?;
    let object = root.get("assistLayout").and_then(Value::as_object).unwrap_or(root);

    let dimension =
        |key, target| object.get(key).and_then(Value::as_u64).filter(|&n| n > 0).unwrap_or(target) as f64;
    let (ref_w, ref_h) = (dimension("width", target_width), dimension("height", target_height));

    let summary_obj = object.get("summary").and_then(Value::as_object);
    let canvas = summary_obj
        .and_then(|summary| summary.get("canvas"))
        .or_else(|| object.get("canvas"))
        .and_then(Value::as_str)
        .filter(|c| valid_canvas(c))
        .unwrap_or("single")
        .to_owned();
    let scene = object
        .get("scene")
        .or_else(|| root.get("scene"))
        .and_then(Value::as_str)
        .and_then(nonempty)
        .map(str::to_owned);
    let summary_caption = summary_obj
        .and_then(|summary| summary.get("caption"))
        .or_else(|| object.get("caption"))
        .or_else(|| root.get("caption"))
        .and_then(Value::as_str)
        .and_then(nonempty)
        .map(str::to_owned);

    let raw_items = layout_items(object, "参考布局")?;
    let mut items = Vec::with_capacity(raw_items.len());
    for (index, item) in raw_items.iter().enumerate() {
        let context = format!("参考布局第 {} 项", index + 1);
        let label = item_label(item, &context)?;
        let field = |key: &str| item[key].as_str().and_then(nonempty).map(str::to_owned);
        let text = field("text");
        if label == "text" && text.is_none() {
            return Err(ApiError::invalid(format!("{context} label=text 时必须提供非空 text")));
        }
        let raw_box = parse_box(&item["bbox"], &context)?;
        let bbox = CoordMode::parse(object, "参考布局")?.to_unit(raw_box, ref_w, ref_h);
        if !valid_relative_box(bbox, 1.) {
            return Err(ApiError::invalid(format!("{context}的坐标超出有效画幅范围")));
        }
        items.push(NormalizedRefItem {
            label: label.to_owned(),
            caption: field("caption").unwrap_or_default(),
            clothing: field("clothing"),
            pose: field("pose"),
            text,
            bbox,
        });
    }
    Ok(ParsedReferenceLayout { canvas, scene, summary_caption, items })
}
